//! Logging in, restoring a stored session, and logging out.
//!
//! A login never touches the account's stores until the homeserver has
//! accepted the credentials: `auth.discover` builds a client without stores,
//! the login request goes out through it, and only then is the real client
//! built on the account's stores and given the new session. A failed or
//! abandoned login therefore leaves nothing behind.

use std::sync::Arc;

use tokio::sync::{broadcast::error::RecvError, watch};

use dirac_protocol::{
    BackendError, ErrorCode,
    accounts::{AccountPhase, AccountSummary, Attention},
    auth::{
        DiscoverParams, LoggedIn, LoginPasswordParams, LoginSsoParams, LoginTokenParams,
        RegisterFlows, RegisterFlowsParams, RegisterParams, Registered, RegistrationStatus,
        ResetPasswordParams, ServerInfo, SsoAction, SsoInfo, SsoProvider, SsoUrl, SsoUrlParams,
    },
};
use matrix_sdk::{
    Client, SessionChange, SessionMeta, SessionTokens, ThreadingSupport,
    authentication::matrix::MatrixSession,
    config::RequestConfig,
    encryption::{BackupDownloadStrategy, EncryptionSettings},
    executor::spawn,
    ruma::api::client::{
        account::{change_password, register},
        session::{
            get_login_types::v3::LoginType,
            login::v3::{LoginInfo, Password, Request as LoginRequest, Token},
        },
        uiaa::{
            AuthData, EmailUserIdentifier, MatrixUserIdentifier, Password as UiaaPassword,
            UserIdentifier,
        },
    },
    sliding_sync::{Version as SlidingSyncVersion, VersionBuilder},
};
use matrix_sdk_ui::sync_service::SyncService;
use serde::{Deserialize, Serialize};

use super::{
    Active, Inner, Phase, notifications,
    timeline::Timelines,
    uia::{EmailPurpose, Refusal, Uia},
    unread, verification,
};
use crate::{
    conn::Asker,
    error::{Context, IntoBackendError, Result},
    host::MediaSession,
};

/// How many servers' lookups are kept for a login to pick from.
const REMEMBERED_SERVERS: usize = 4;

/// What `auth.discover` found, kept for the login that follows it.
pub(crate) struct Discovered {
    /// A client without stores, used only for requests that need no session.
    probe: Client,
    info: ServerInfo,
}

/// A session as it is stored between runs.
#[derive(Serialize, Deserialize)]
struct StoredSession {
    homeserver: String,
    auth: StoredAuth,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum StoredAuth {
    Matrix(MatrixSession),
}

/// The server part of whatever the user typed: `example.org`, a URL, or an
/// MXID.
fn server_of(input: &str) -> &str {
    let input = input.trim();
    match input
        .strip_prefix('@')
        .and_then(|rest| rest.split_once(':'))
    {
        Some((_, server)) => server,
        None => input,
    }
}

/// Whether the backend can sync with a homeserver offering these sliding sync
/// versions. The SDK's sync loop sends the unstable (MSC4186) request only,
/// which is also what a login and a restart ask for, so a homeserver that
/// offers only the stable endpoint would take a login and then never send a
/// room list.
fn can_sync_with(versions: &[SlidingSyncVersion]) -> bool {
    versions
        .iter()
        .any(|version| matches!(version, SlidingSyncVersion::Unstable))
}

/// A single sign-on address that tells the homeserver what the user came
/// for (`action`, in the spec since v1.8), which it may show or act on.
fn for_action(url: String, action: Option<SsoAction>) -> Result<String> {
    let action = match action {
        None | Some(SsoAction::Login) => return Ok(url),
        Some(SsoAction::Register) => "register",
    };
    let mut url = url::Url::parse(&url).context("reading the single sign-on address")?;
    url.query_pairs_mut().append_pair("action", action);
    Ok(url.to_string())
}

/// Requests sent while someone waits on the login or registration screen:
/// a refusal, a limit with the time to try again included, is theirs to
/// see at once. The SDK would otherwise wait out a rate limit, minutes on
/// common servers.
pub(super) fn at_once() -> RequestConfig {
    RequestConfig::default().disable_retry()
}

/// The account was shut down before it could start.
fn shut_down() -> BackendError {
    BackendError::new(ErrorCode::Cancelled, "the account was shut down")
}

impl Discovered {
    /// Refuses a homeserver the backend cannot sync with, before an account
    /// is made or logged in there.
    fn check_can_sync(&self) -> Result<()> {
        if self.info.sliding_sync {
            Ok(())
        } else {
            Err(BackendError::unsupported(
                "this homeserver does not offer simplified sliding sync, which Dirac requires",
            ))
        }
    }
}

impl Inner {
    fn session_key(&self) -> String {
        format!("session/{}", self.slot)
    }

    /// The client on the account's stores.
    async fn build_client(&self, homeserver: &str) -> Result<Client> {
        let location = self.host.store_location(&self.slot);
        let builder = Client::builder()
            .homeserver_url(homeserver)
            // The backend requires simplified sliding sync; asking for it
            // outright keeps a restart from needing the network. Unstable
            // is the only version the SDK's sync loop speaks; see
            // `can_sync_with`.
            .sliding_sync_version_builder(VersionBuilder::Unstable)
            .handle_refresh_tokens()
            // Threads are kept apart from the room's own timeline, with a
            // summary on the message each starts at. Subscribing to threads
            // is a matter of homeserver support that is not there yet.
            .with_threading_support(ThreadingSupport::Enabled {
                with_subscriptions: false,
            })
            .with_encryption_settings(EncryptionSettings {
                auto_enable_cross_signing: true,
                backup_download_strategy: BackupDownloadStrategy::AfterDecryptionFailure,
                auto_enable_backups: true,
            });
        #[cfg(not(target_family = "wasm"))]
        let builder = match self.host.proxy() {
            Some(proxy) => builder.proxy(proxy),
            None => builder,
        };
        #[cfg(not(target_family = "wasm"))]
        let builder = builder.sqlite_store(&location, None);
        #[cfg(target_family = "wasm")]
        let builder = builder.indexeddb_store(&location, None);
        builder
            .build()
            .await
            .context("opening the account's stores")
    }

    /// Runs once when the account is created: picks up a stored session.
    pub(super) async fn restore(self: &Arc<Self>) {
        let stored = match self.host.load(&self.session_key()).await {
            Ok(Some(json)) => {
                serde_json::from_str::<StoredSession>(&json).map_err(|e| e.to_string())
            }
            Ok(None) => {
                // A login that stopped before it stored its session may have
                // claimed its user already.
                if let Err(error) = self.claims.release(&self.slot).await {
                    tracing::warn!(%error, "could not give the account's user up");
                }
                self.update_summary(|s| s.phase = AccountPhase::Pending);
                self.phase.send_replace(Phase::NoSession);
                return;
            }
            Err(error) => Err(error),
        };
        let result = match stored {
            Ok(stored) => self.restore_stored(stored).await,
            Err(error) => Err(BackendError::internal(format!(
                "reading the stored session: {error}"
            ))),
        };
        if result.is_err() && self.closing() {
            // Shut down while it was being restored: it stays down, and the
            // stored session stays for the next run.
            self.phase.send_replace(Phase::NoSession);
            return;
        }
        if let Err(error) = result {
            tracing::error!(slot = %self.slot, %error, "could not restore the session");
            self.update_summary(|s| {
                s.phase = AccountPhase::Failed;
                s.attention = Some(Attention::LoggedOut);
            });
            self.phase.send_replace(Phase::Failed(error.message));
        }
    }

    async fn restore_stored(self: &Arc<Self>, stored: StoredSession) -> Result<()> {
        let StoredAuth::Matrix(session) = stored.auth;
        // Shown while the stores open, which can take a moment.
        self.update_summary(|s| {
            s.account = session.meta.user_id.to_string();
            s.user_id = Some(session.meta.user_id.to_string());
            s.device_id = Some(session.meta.device_id.to_string());
            s.homeserver = Some(stored.homeserver.clone());
        });
        let client = self.build_client(&stored.homeserver).await?;
        client
            .restore_session(session)
            .await
            .context("restoring the session")?;
        self.activate(client).await?;
        Ok(())
    }

    pub(super) async fn discover(&self, params: DiscoverParams) -> Result<ServerInfo> {
        let server = server_of(&params.server);
        if server.is_empty() {
            return Err(BackendError::bad_request("no homeserver given"));
        }
        let probe = Client::builder().server_name_or_homeserver_url(server);
        #[cfg(not(target_family = "wasm"))]
        let probe = match self.host.proxy() {
            Some(proxy) => probe.proxy(proxy),
            None => probe,
        };
        let probe = probe.build().await.map_err(|e| {
            BackendError::new(
                ErrorCode::NotFound,
                format!("no homeserver at {server}: {e}"),
            )
        })?;

        let versions = probe
            .supported_versions()
            .await
            .context("asking the homeserver for its versions")?;
        let sliding_sync = can_sync_with(&probe.available_sliding_sync_versions().await);
        let flows = probe
            .matrix_auth()
            .get_login_types()
            .await
            .context("asking the homeserver how to log in")?;

        let mut password_login = false;
        let mut sso = None;
        for flow in flows.flows {
            match flow {
                LoginType::Password(_) => password_login = true,
                LoginType::Sso(flow) => {
                    sso = Some(SsoInfo {
                        providers: flow
                            .identity_providers
                            .into_iter()
                            .map(|p| SsoProvider {
                                id: p.id,
                                name: p.name,
                                icon: p.icon.map(|i| i.to_string()),
                                brand: p.brand.map(|b| b.to_string()),
                            })
                            .collect(),
                    });
                }
                _ => {}
            }
        }
        let oauth = probe.oauth().server_metadata().await.is_ok();

        let info = ServerInfo {
            base_url: probe.homeserver().to_string(),
            versions: versions
                .versions
                .iter()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect(),
            sliding_sync,
            password_login,
            sso,
            oauth,
        };
        let mut discovered = self.discovered.lock().unwrap();
        discovered.retain(|(known, _)| known != server);
        if discovered.len() >= REMEMBERED_SERVERS {
            discovered.remove(0);
        }
        discovered.push((
            server.to_owned(),
            Arc::new(Discovered {
                probe,
                info: info.clone(),
            }),
        ));
        Ok(info)
    }

    /// What `auth.discover` found for a server.
    fn discovered(&self, server: &str) -> Result<Arc<Discovered>> {
        let server = server_of(server);
        self.discovered
            .lock()
            .unwrap()
            .iter()
            .find(|(known, _)| known == server)
            .map(|(_, discovered)| discovered.clone())
            .ok_or_else(|| BackendError::bad_request(format!("auth.discover {server} first")))
    }

    pub(super) async fn sso_url(&self, params: SsoUrlParams) -> Result<SsoUrl> {
        let discovered = self.discovered(&params.server)?;
        let url = discovered
            .probe
            .matrix_auth()
            .get_sso_login_url(&params.redirect_url, params.idp_id.as_deref())
            .await
            .context("building the single sign-on address")?;
        Ok(SsoUrl {
            url: for_action(url, params.action)?,
        })
    }

    pub(super) async fn register_flows(
        &self,
        params: RegisterFlowsParams,
    ) -> Result<RegisterFlows> {
        let discovered = self.discovered(&params.server)?;
        let status = |status| RegisterFlows {
            status,
            flows: Vec::new(),
            params: Default::default(),
            retry_after_ms: None,
        };
        // Asked with nothing, a homeserver that takes new accounts answers
        // with what it wants first.
        let refused = match discovered
            .probe
            .send(register::v3::Request::new())
            .with_request_config(at_once())
            .await
        {
            Err(refused) => refused,
            Ok(_) => {
                return Err(BackendError::internal(
                    "the homeserver made an account without a name or password",
                ));
            }
        };
        if let Some(info) = refused.as_uiaa_response() {
            return Ok(RegisterFlows {
                flows: info
                    .flows
                    .iter()
                    .map(|flow| flow.stages.iter().map(|s| s.as_str().to_owned()).collect())
                    .collect(),
                params: info
                    .params
                    .as_ref()
                    .and_then(|params| serde_json::from_str(params.get()).ok())
                    .unwrap_or_default(),
                ..status(RegistrationStatus::Open)
            });
        }
        let error = refused.into_backend_error();
        Ok(match error.matrix.as_ref() {
            Some(matrix) if matrix.status == 403 => status(RegistrationStatus::Disabled),
            Some(matrix) if matrix.status == 429 => RegisterFlows {
                retry_after_ms: matrix.retry_after_ms,
                ..status(RegistrationStatus::Limited)
            },
            Some(matrix) if matrix.status == 400 => status(RegistrationStatus::Invalid),
            _ => return Err(error),
        })
    }

    /// Creates the account, answering what the homeserver asks through the
    /// user, and starts on the session the homeserver hands out with it. A
    /// homeserver may make the account without a session; the slot stays a
    /// blank login then, for the user to log in.
    pub(super) async fn register(
        self: &Arc<Self>,
        params: RegisterParams,
        asker: &Asker,
    ) -> Result<Registered> {
        self.until_restored().await;
        if matches!(*self.phase.borrow(), Phase::Active(_)) {
            return Err(BackendError::bad_request("already logged in"));
        }
        let discovered = self.discovered(&params.server)?;
        discovered.check_can_sync()?;
        let probe = discovered.probe.clone();
        let device_name = params
            .device_name
            .clone()
            .unwrap_or_else(|| self.host.device_name());
        let username = params.username.trim().to_owned();
        let password = params.password.clone();
        let response = Uia::new(asker, probe.homeserver())
            .email(probe.clone(), EmailPurpose::Register)
            .run(|auth| {
                let mut request = register::v3::Request::new();
                request.username = Some(username.clone());
                request.password = Some(password.clone());
                request.initial_device_display_name = Some(device_name.clone());
                request.refresh_token = true;
                request.auth = auth;
                let probe = probe.clone();
                async move {
                    probe
                        .send(request)
                        .with_request_config(at_once())
                        .await
                        .map_err(Refusal::from_http)
                }
            })
            .await?;
        let (Some(access_token), Some(device_id)) = (response.access_token, response.device_id)
        else {
            return Ok(Registered {
                account: response.user_id.to_string(),
                signed_in: false,
                device_id: None,
            });
        };
        let session = MatrixSession {
            meta: SessionMeta {
                user_id: response.user_id,
                device_id,
            },
            tokens: SessionTokens {
                access_token,
                refresh_token: response.refresh_token,
            },
        };
        let homeserver = discovered.info.base_url.clone();
        let logged_in = self.start_session(&homeserver, session).await?;
        // The homeserver may want the password again for the identity.
        let identifier =
            UserIdentifier::Matrix(MatrixUserIdentifier::new(logged_in.account.clone()));
        let auth = AuthData::Password(UiaaPassword::new(identifier, params.password));
        self.set_up_identity(Some(auth)).await;
        Ok(Registered {
            account: logged_in.account,
            signed_in: true,
            device_id: Some(logged_in.device_id),
        })
    }

    /// Sets a new password for the account behind an email address: the
    /// homeserver mails a link, and takes the password once the user has
    /// followed it. A homeserver that also wants the password stage has it
    /// name the address. Other devices stay signed in.
    pub(super) async fn reset_password(
        &self,
        params: ResetPasswordParams,
        asker: &Asker,
    ) -> Result<()> {
        let discovered = self.discovered(&params.server)?;
        let probe = discovered.probe.clone();
        let mut uia = Uia::new(asker, probe.homeserver())
            .identity(UserIdentifier::Email(EmailUserIdentifier::new(
                params.email.trim().to_owned(),
            )))
            .email(probe.clone(), EmailPurpose::ResetPassword);
        uia.send_email_first(&params.email).await?;
        let new_password = params.new_password;
        uia.run(|auth| {
            let mut request = change_password::v3::Request::new(new_password.clone());
            request.logout_devices = false;
            request.auth = auth;
            let probe = probe.clone();
            async move {
                probe
                    .send(request)
                    .with_request_config(at_once())
                    .await
                    .map(|_| ())
                    .map_err(Refusal::from_http)
            }
        })
        .await
    }

    pub(super) async fn login_password(
        self: &Arc<Self>,
        params: LoginPasswordParams,
    ) -> Result<LoggedIn> {
        let user = params.user.trim();
        // An address with an @ that is not an MXID is an email address.
        let identifier = if !user.starts_with('@') && user.contains('@') {
            UserIdentifier::Email(EmailUserIdentifier::new(user.to_owned()))
        } else {
            UserIdentifier::Matrix(MatrixUserIdentifier::new(user.to_owned()))
        };
        let info = LoginInfo::Password(Password::new(identifier.clone(), params.password.clone()));
        let logged_in = self.login(&params.server, info, params.device_name).await?;
        // The homeserver may want the password again for this; it is at hand.
        let auth = AuthData::Password(UiaaPassword::new(identifier, params.password));
        self.set_up_identity(Some(auth)).await;
        Ok(logged_in)
    }

    /// Gives an account that has never used encryption its identity, in the
    /// background. An account that has one is left alone.
    async fn set_up_identity(&self, auth: Option<AuthData>) {
        let Ok(active) = self.active().await else {
            return;
        };
        let client = active.client.clone();
        spawn(async move {
            client
                .encryption()
                .wait_for_e2ee_initialization_tasks()
                .await;
            if let Err(error) = client
                .encryption()
                .bootstrap_cross_signing_if_needed(auth)
                .await
            {
                tracing::warn!(%error, "could not set up the account's identity");
            }
        });
    }

    pub(super) async fn login_token(
        self: &Arc<Self>,
        params: LoginTokenParams,
    ) -> Result<LoggedIn> {
        let info = LoginInfo::Token(Token::new(params.token));
        let logged_in = self.login(&params.server, info, params.device_name).await?;
        // Homeservers take a first identity without asking who is there.
        self.set_up_identity(None).await;
        Ok(logged_in)
    }

    /// Single sign-on in the system's browser: the homeserver sends the
    /// browser back to a loopback address of this backend with a login
    /// token, which logs in.
    #[cfg(not(target_family = "wasm"))]
    pub(super) async fn login_sso(self: &Arc<Self>, params: LoginSsoParams) -> Result<LoggedIn> {
        /// How long the browser has to come back.
        const PATIENCE: std::time::Duration = std::time::Duration::from_secs(300);

        let discovered = self.discovered(&params.server)?;
        let loopback = super::loopback::Loopback::bind().await?;
        let url = discovered
            .probe
            .matrix_auth()
            .get_sso_login_url(&loopback.redirect_url, params.idp_id.as_deref())
            .await
            .context("building the single sign-on address")?;
        let url = for_action(url, params.action)?;

        // A sign-on started again gives up the one before.
        let (give_up, given_up) = tokio::sync::oneshot::channel();
        if let Some(previous) = self.sso_waiting.lock().unwrap().replace(give_up) {
            let _ = previous.send(());
        }
        self.host
            .open_url(&url)
            .map_err(|error| BackendError::unsupported(format!("opening the browser: {error}")))?;

        let (token, arrival) = tokio::select! {
            arrived = tokio::time::timeout(PATIENCE, loopback.token()) => match arrived {
                Ok(arrived) => arrived?,
                Err(_) => {
                    return Err(BackendError::new(
                        ErrorCode::Cancelled,
                        "the browser did not come back in time",
                    ));
                }
            },
            _ = given_up => {
                return Err(BackendError::new(ErrorCode::Cancelled, "another sign-on started"));
            }
        };
        let logged_in = self
            .login_token(LoginTokenParams {
                server: params.server,
                token,
                device_name: params.device_name,
            })
            .await;
        // The browser hears how it went only now, so it never says "signed
        // in" for a token the homeserver refused.
        arrival.finish(logged_in.is_ok()).await;
        logged_in
    }

    #[cfg(target_family = "wasm")]
    pub(super) async fn login_sso(self: &Arc<Self>, _params: LoginSsoParams) -> Result<LoggedIn> {
        Err(BackendError::unsupported(
            "in a browser, single sign-on goes through auth.ssoUrl",
        ))
    }

    async fn login(
        self: &Arc<Self>,
        server: &str,
        info: LoginInfo,
        device_name: Option<String>,
    ) -> Result<LoggedIn> {
        // The slot's start ends first. One that restores a stored session
        // leaves the account logged in, which this then refuses; one that
        // finds none would otherwise mark the account logged out after this
        // had started it.
        self.until_restored().await;
        if matches!(*self.phase.borrow(), Phase::Active(_)) {
            return Err(BackendError::bad_request("already logged in"));
        }
        let discovered = self.discovered(server)?;
        discovered.check_can_sync()?;

        let mut request = LoginRequest::new(info);
        request.initial_device_display_name =
            Some(device_name.unwrap_or_else(|| self.host.device_name()));
        request.refresh_token = true;
        let response = discovered
            .probe
            .send(request)
            .with_request_config(at_once())
            .await
            .context("logging in")?;

        let session = MatrixSession {
            meta: SessionMeta {
                user_id: response.user_id,
                device_id: response.device_id,
            },
            tokens: SessionTokens {
                access_token: response.access_token,
                refresh_token: response.refresh_token,
            },
        };
        let homeserver = discovered.info.base_url.clone();
        self.start_session(&homeserver, session).await
    }

    /// Takes a session the homeserver has just handed out (a login or a
    /// registration) and starts on it, unless this device has the account
    /// already. A session that cannot start is ended on the homeserver, so
    /// that it does not stay behind as a device nobody uses.
    async fn start_session(
        self: &Arc<Self>,
        homeserver: &str,
        session: MatrixSession,
    ) -> Result<LoggedIn> {
        let logged_in = LoggedIn {
            account: session.meta.user_id.to_string(),
            device_id: session.meta.device_id.to_string(),
        };
        if let Err(error) = self.claims.claim(&self.slot, &logged_in.account).await {
            self.end_session(homeserver, session).await;
            return Err(error);
        }
        let started = async {
            let client = self.build_client(homeserver).await?;
            client
                .restore_session(session.clone())
                .await
                .context("starting the session")?;
            self.save_session(&client).await?;
            self.activate(client).await
        }
        .await;
        if let Err(error) = started {
            if error.code == ErrorCode::Cancelled && self.closing() {
                // Shut down as the login ended, after its session was
                // stored: the next run picks it up.
                return Err(error);
            }
            let _ = self.host.remove(&self.session_key()).await;
            if let Err(error) = self.claims.release(&self.slot).await {
                tracing::warn!(%error, "could not give the account's user up");
            }
            self.end_session(homeserver, session).await;
            return Err(error);
        }
        Ok(logged_in)
    }

    /// Ends a session on the homeserver that this device will not use, from
    /// a client of its own that stores nothing.
    async fn end_session(&self, homeserver: &str, session: MatrixSession) {
        let builder = Client::builder().homeserver_url(homeserver);
        #[cfg(not(target_family = "wasm"))]
        let builder = match self.host.proxy() {
            Some(proxy) => builder.proxy(proxy),
            None => builder,
        };
        let ended = async {
            let client = builder.build().await.map_err(|e| e.to_string())?;
            client
                .restore_session(session)
                .await
                .map_err(|e| e.to_string())?;
            client.logout().await.map_err(|e| e.to_string())
        }
        .await;
        if let Err(error) = ended {
            tracing::warn!(%error, "could not end a session this device does not use");
        }
    }

    /// Hands the host's media route the current access token.
    async fn publish_media_session(&self, client: &Client) {
        let session = client.access_token().map(|access_token| MediaSession {
            homeserver: client.homeserver().to_string(),
            access_token,
        });
        if let Err(error) = self.host.set_media_session(&self.slot, session).await {
            tracing::warn!(%error, "could not hand the media session to the host");
        }
    }

    async fn save_session(&self, client: &Client) -> Result<()> {
        let session = client
            .matrix_auth()
            .session()
            .ok_or_else(|| BackendError::internal("no session to store"))?;
        let stored = StoredSession {
            homeserver: client.homeserver().to_string(),
            auth: StoredAuth::Matrix(session),
        };
        let json = serde_json::to_string(&stored).context("storing the session")?;
        self.host
            .save(&self.session_key(), &json)
            .await
            .context("storing the session")
    }

    /// Starts syncing and everything else a logged-in account does.
    async fn activate(self: &Arc<Self>, client: Client) -> Result<Arc<Active>> {
        // Before anything here sends a request: the homeserver can end the
        // session in answer to the very first.
        let mut changes = client.subscribe_to_session_changes();
        let user_id = client
            .user_id()
            .ok_or_else(|| BackendError::internal("client has no session"))?
            .to_owned();
        let sync = SyncService::builder(client.clone())
            .with_offline_mode()
            .build()
            .await
            .context("setting up sync")?;
        let room_list = sync
            .room_list_service()
            .all_rooms()
            .await
            .context("setting up the room list")?;

        // The events of each sync that notify by the rules are handed to
        // the UIs that listen (`notifications::announce_task`).
        let notifications = notifications::feed();

        let devices_changed = tokio::sync::broadcast::channel(8).0;
        let verifications = verification::Verifications::new(devices_changed.clone());
        verifications.listen(&client);

        let active = Arc::new(Active {
            client: client.clone(),
            sync: Arc::new(sync),
            room_list,
            user_id: user_id.clone(),
            timelines: Timelines::default(),
            notifications,
            devices_changed,
            state_sent: tokio::sync::broadcast::channel(16).0,
            state_cache: Default::default(),
            verifications,
            unread_rules: watch::channel(Arc::new(unread::Rules::new(
                self.load_unread_rules().await,
            )))
            .0,
            chases: Default::default(),
            resetting: Default::default(),
            resets_done: Default::default(),
            ended: eyeball::SharedObservable::new(false),
            tasks: Default::default(),
        });

        // An account shut down while it got here is not started. Nothing
        // has run yet, and the client goes with `active`.
        if self.closing() {
            return Err(shut_down());
        }

        self.update_summary(|s| {
            s.account = user_id.to_string();
            s.user_id = Some(user_id.to_string());
            s.device_id = client.device_id().map(|d| d.to_string());
            s.homeserver = Some(client.homeserver().to_string());
            s.phase = AccountPhase::Ready;
            s.attention = None;
        });

        self.publish_media_session(&client).await;
        // The homeserver's counts are taken in from the first sync on, and
        // what comes after it is announced.
        active.keep(spawn(super::unread::sync_task(
            active.clone(),
            client.subscribe_to_all_room_updates(),
        )));
        let (live, handle) =
            notifications::live_updates(&client, active.sync.room_list_service().state());
        active.keep(spawn(notifications::announce_task(
            active.clone(),
            live,
            handle,
        )));
        active.sync.start().await;

        // Refreshed tokens must outlive this run; a token the server no
        // longer knows means the user has to log in again.
        let this = self.clone();
        let session_client = client.clone();
        let sync = active.sync.clone();
        let ended = active.ended.clone();
        active.keep(spawn(async move {
            let store = async || {
                if let Err(error) = this.save_session(&session_client).await {
                    tracing::error!(%error, "could not store the refreshed session");
                }
                this.publish_media_session(&session_client).await;
            };
            loop {
                match changes.recv().await {
                    Ok(SessionChange::TokensRefreshed) => store().await,
                    Ok(SessionChange::UnknownToken(data)) => {
                        let attention = if data.soft_logout {
                            Attention::SoftLogout
                        } else {
                            Attention::LoggedOut
                        };
                        this.update_summary(|s| s.attention = Some(attention));
                        if !data.soft_logout {
                            // Nothing the server says will bring this session
                            // back, and a sync left running asks again and
                            // again.
                            super::stop_sync(&sync).await;
                            // The SDK may leave its sync in an error state
                            // for this: the session shows it as stopped.
                            ended.set(true);
                        }
                    }
                    // The channel holds a single change, and several requests
                    // that fail together each announce theirs. The latest is
                    // still to come; one that was skipped may have been new
                    // tokens.
                    Err(RecvError::Lagged(_)) => store().await,
                    Err(RecvError::Closed) => break,
                }
            }
        }));
        active.keep(spawn(super::session::summary_task(
            self.clone(),
            active.clone(),
        )));
        active.keep(spawn(super::reconcile::reconcile_task(active.clone())));
        active.keep(spawn(super::reconcile::own_membership_task(active.clone())));
        active.keep(spawn(super::warm::warm_task(active.clone())));

        // Published under the lock shutdown takes to say it is closing, so
        // that either it sees this account active and stops it, or this
        // sees it closing and stops itself.
        let closed = {
            let closing = self.closing.lock().unwrap();
            if !*closing {
                self.phase.send_replace(Phase::Active(active.clone()));
            }
            *closing
        };
        if closed {
            super::stop_sync(&active.sync).await;
            active.stop_tasks();
            return Err(shut_down());
        }
        Ok(active)
    }

    /// Stops the account, ends its session on the homeserver and deletes
    /// what this device stored for it. The slot is a blank login again: its
    /// MXID is free for another login, and a login on it starts on new
    /// stores, not on the ones of a device that no longer exists.
    pub(super) async fn logout(&self) -> Result<()> {
        if !self.sign_out().await? {
            return Ok(());
        }
        let slot = self.slot.clone();
        self.update_summary(|s| {
            *s = AccountSummary {
                account: crate::app::pending_key(&slot),
                slot,
                phase: AccountPhase::Pending,
                user_id: None,
                device_id: None,
                homeserver: None,
                display_name: None,
                avatar_url: None,
                label: None,
                order: 0,
                sync: Default::default(),
                unread: Default::default(),
                attention: None,
            };
        });
        Ok(())
    }

    /// Everything a logout does but show the slot as a blank login: false
    /// when there was no session to end.
    async fn sign_out(&self) -> Result<bool> {
        // A session still being restored is ended once it is, so that the
        // restore does not carry on on stores this deleted.
        self.until_restored().await;
        let phase = self.phase.borrow().clone();
        let Phase::Active(active) = phase else {
            return Ok(false);
        };
        super::stop_sync(&active.sync).await;
        // The session is gone on this device whatever the server says; a
        // logout that fails only leaves a dead device listed on the account.
        if let Err(error) = active.client.logout().await {
            tracing::warn!(%error, "the homeserver did not confirm the logout");
        }
        active.stop_tasks();
        if let Err(error) = self.host.set_media_session(&self.slot, None).await {
            tracing::warn!(%error, "could not withdraw the media session from the host");
        }
        self.host
            .remove(&self.session_key())
            .await
            .context("removing the stored session")?;
        self.forget_unread_rules().await;
        self.phase.send_replace(Phase::NoSession);
        // Streams end once they see the phase change; this was the last
        // hold on the client the commands had.
        drop(active);
        self.host
            .delete_stores(&self.slot)
            .await
            .context("deleting the account's stores")?;
        self.claims.release(&self.slot).await?;
        Ok(true)
    }

    pub(super) async fn wipe(&self) -> Result<()> {
        // The slot goes away after this. Shown as a blank login meanwhile,
        // it would be picked up by a login page that opens as the account
        // goes (the UI leaves for one as soon as nobody is signed in), and
        // that login would run on a slot about to vanish.
        self.sign_out().await?;
        self.discovered.lock().unwrap().clear();
        self.host
            .remove(&self.session_key())
            .await
            .context("removing the stored session")?;
        self.host
            .delete_stores(&self.slot)
            .await
            .context("deleting the account's stores")
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use dirac_protocol::Down;
    use serde_json::json;

    use super::*;
    use crate::{
        AccountBackend, Connection,
        account::{Claims, fake},
        host::native::DirHost,
    };

    /// The registry's side, recording what the account claimed.
    #[derive(Default)]
    struct Recorded(Mutex<Vec<String>>);

    #[matrix_sdk::async_trait]
    impl Claims for Recorded {
        async fn claim(&self, slot: &str, user_id: &str) -> Result<()> {
            self.0
                .lock()
                .unwrap()
                .push(format!("claim {slot} {user_id}"));
            Ok(())
        }

        async fn release(&self, slot: &str) -> Result<()> {
            self.0.lock().unwrap().push(format!("release {slot}"));
            Ok(())
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_registration_without_a_session_leaves_a_blank_login() {
        let homeserver = fake::homeserver(|received| {
            fake::basics(received).unwrap_or_else(|| {
                match (received.method.as_str(), received.path.as_str()) {
                    ("POST", "/_matrix/client/v3/register") if received.body["auth"].is_null() => (
                        401,
                        json!({ "flows": [{ "stages": ["m.login.dummy"] }], "session": "s" }),
                    ),
                    // Made, but not logged in to (`inhibit_login`, or a
                    // homeserver that wants the email confirmed first).
                    ("POST", "/_matrix/client/v3/register") => {
                        (200, json!({ "user_id": "@new:example.org" }))
                    }
                    _ => (404, json!({ "errcode": "M_UNRECOGNIZED", "error": "no" })),
                }
            })
        })
        .await;
        let dir = std::env::temp_dir().join(format!("dirac-register-{}", crate::util::random_id()));
        let claims = Arc::new(Recorded::default());
        let account = AccountBackend::new(
            Arc::new(DirHost::new(&dir, "Dirac test")),
            "slot",
            claims.clone(),
        );
        account
            .inner
            .discover(DiscoverParams {
                server: homeserver.clone(),
            })
            .await
            .expect("discovered");

        let (sent, mut received) = tokio::sync::mpsc::unbounded_channel();
        let conn = Connection::new(Arc::new(move |down| {
            let _ = sent.send(down);
        }));
        let asker = Asker::new(conn.clone(), 1);
        let registering = account.inner.register(
            RegisterParams {
                server: homeserver,
                username: "new".to_owned(),
                password: "a password".to_owned(),
                device_name: None,
            },
            &asker,
        );
        let answering = async {
            let Some(Down::Ask { id, .. }) = received.recv().await else {
                panic!("expected a question");
            };
            conn.answer(id, json!({ "stage": "m.login.dummy" }));
        };
        let (registered, ()) = tokio::join!(registering, answering);
        let registered = registered.expect("the account was made");
        assert_eq!(
            registered,
            Registered {
                account: "@new:example.org".to_owned(),
                signed_in: false,
                device_id: None,
            }
        );
        // The slot is still a blank login, with nothing claimed or stored.
        assert!(matches!(*account.inner.phase.borrow(), Phase::NoSession));
        assert_eq!(account.current_summary().phase, AccountPhase::Pending);
        assert!(
            !claims
                .0
                .lock()
                .unwrap()
                .iter()
                .any(|c| c.starts_with("claim")),
            "{:?}",
            claims.0.lock().unwrap()
        );
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn only_the_unstable_sliding_sync_can_be_synced_with() {
        use SlidingSyncVersion::{Stable, Unstable};
        assert!(can_sync_with(&[Unstable]));
        assert!(can_sync_with(&[Stable, Unstable]));
        // The stable endpoint alone: a login would go through, and no room
        // list would ever come.
        assert!(!can_sync_with(&[Stable]));
        assert!(!can_sync_with(&[]));
    }
}
