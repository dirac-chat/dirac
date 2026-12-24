//! Signing in a new device with a QR code (MSC4108 and MSC4388), as the new
//! device (`auth.loginQr`) and as the one that is signed in (`devices.link`).
//!
//! The two devices talk over a mailbox at the homeserver, encrypted from end
//! to end; the code carries the key, and the two digits the user copies from
//! one screen to the other prove that nobody stands between them. The new
//! device then asks the homeserver's OAuth 2.0 server for a session, which the
//! user approves on the other device, and gets the account's keys from there.

use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

use dirac_protocol::{
    BackendError, ErrorCode,
    auth::{DiscoverParams, LoggedIn},
    qr::{
        LinkDeviceParams, LoginQrParams, QrCancelParams, QrCheckCodeParams, QrLogin,
        QrLoginFailure, QrLoginPhase, QrLoginSupport,
    },
    verification::QrCode,
};
use eyeball::SharedObservable;
use futures_util::{StreamExt, pin_mut, stream::FuturesUnordered};
use matrix_sdk::{
    Client, HttpError,
    authentication::oauth::{
        ClientRegistrationData,
        error::OAuthDiscoveryError,
        qrcode::{
            CheckCodeSender, DeviceAuthorizationOAuthError, DeviceCodeErrorResponseType,
            GeneratedQrProgress, GrantLoginProgress, LoginFailureReason, LoginProgress,
            QRCodeGrantLoginError, QRCodeLoginError, QrCodeData, QrCodeIntent, QrCodeIntentData,
            QrCodeSession, QrProgress, SecureChannelError,
        },
        registration::{ApplicationType, ClientMetadata, Localized, OAuthGrantType},
    },
    ruma::{
        api::client::{
            discovery::get_authorization_server_metadata::v1::{
                AuthorizationServerMetadata, GrantType,
            },
            rendezvous::discover_rendezvous,
        },
        serde::Raw,
    },
    sleep::sleep,
};
use tokio_util::sync::CancellationToken;

use super::{
    Active, Closing, Inner,
    auth::{Discovered, at_once},
};
use crate::{
    conn::{Asker, Connection, Emitter},
    error::{Context, Result},
};

/// How long codes are shown for the other device to scan before the user has
/// to ask again.
const SHOWN_FOR: Duration = Duration::from_secs(15 * 60);

/// How long one code is shown at most.
const LONGEST_SHOWN: Duration = Duration::from_secs(100);

/// How long one code is shown at least, whatever its homeserver says of it.
const SHORTEST_SHOWN: Duration = Duration::from_secs(5);

/// How long a code still works after another took its place, for whoever had
/// the camera on it.
const REPLACED_FOR: Duration = Duration::from_secs(20);

/// How long a homeserver that has had too many requests is asked again.
const LIMITED_FOR: Duration = Duration::from_secs(20);

/// The shortest wait before it is.
const LIMITED_AT_LEAST: Duration = Duration::from_secs(1);

/// How often a sign-in looks whether the window it runs for is still there.
const WINDOW_CHECK: Duration = Duration::from_secs(5);

/// The sign-ins with a QR code of one account: the one under way, if any, and
/// what the UIs see of it or of the last.
#[derive(Default)]
pub(super) struct QrLogins {
    state: SharedObservable<Option<QrLogin>>,
    running: Mutex<Running>,
}

#[derive(Default)]
struct Running {
    attempt: String,
    /// The attempt that was canceled before it began, if one was.
    canceled: Option<String>,
    cancel: Option<CancellationToken>,
    check: Option<CheckCodeSender>,
}

impl QrLogins {
    /// Starts an attempt, which ends the one before it.
    fn start(self: &Arc<Self>, name: String) -> Attempt {
        let cancel = CancellationToken::new();
        let mut running = self.running.lock().unwrap();
        if let Some(previous) = running.cancel.replace(cancel.clone()) {
            previous.cancel();
        }
        if running.canceled.take().is_some_and(|early| early == name) {
            cancel.cancel();
        }
        running.attempt.clone_from(&name);
        running.check = None;
        let attempt = Attempt {
            logins: self.clone(),
            name,
            cancel,
        };
        self.state.set(Some(attempt.phase(QrLoginPhase::Starting)));
        attempt
    }

    /// Ends the attempt if it is under way, which tells the other device. One
    /// that has not begun, as the two commands may overtake each other, ends
    /// as it does.
    pub(super) fn cancel(&self, params: QrCancelParams) {
        let mut running = self.running.lock().unwrap();
        if running.attempt == params.attempt {
            if let Some(cancel) = &running.cancel {
                cancel.cancel();
            }
        } else {
            running.canceled = Some(params.attempt);
        }
    }

    /// Hands over the digits the other device shows.
    pub(super) async fn check_code(&self, params: &QrCheckCodeParams) -> Result<()> {
        let digits = params.code.trim();
        let code = (digits.len() == 2 && digits.bytes().all(|b| b.is_ascii_digit()))
            .then(|| digits.parse().ok())
            .flatten()
            .ok_or_else(|| BackendError::bad_request("the code is two digits"))?;
        let check = {
            let mut running = self.running.lock().unwrap();
            (running.attempt == params.attempt)
                .then(|| running.check.take())
                .flatten()
        };
        check
            .ok_or_else(|| BackendError::not_found("no sign-in waits for the digits"))?
            .send(code)
            .await
            .map_err(|_| BackendError::not_found("the sign-in is over"))
    }

    pub(super) async fn stream(&self, emitter: &Emitter) -> Result<()> {
        let mut state = self.state.subscribe();
        emitter.snap(&state.get());
        while let Some(now) = state.next().await {
            emitter.snap(&now);
        }
        Ok(())
    }
}

/// One sign-in under way. Dropped before it ended, it is cancelled.
struct Attempt {
    logins: Arc<QrLogins>,
    name: String,
    cancel: CancellationToken,
}

impl Drop for Attempt {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}

impl Attempt {
    fn phase(&self, phase: QrLoginPhase) -> QrLogin {
        QrLogin {
            attempt: self.name.clone(),
            phase,
            code: None,
            check_code: None,
            user_code: None,
            approval_url: None,
            failure: None,
            message: None,
        }
    }

    /// Shows `state`, unless a later attempt is under way.
    fn tell(&self, state: QrLogin) {
        let mut running = self.logins.running.lock().unwrap();
        if running.attempt != self.name {
            return;
        }
        if state.phase != QrLoginPhase::EnterCheckCode {
            running.check = None;
        }
        self.logins.state.set(Some(state));
    }

    fn scanned_there(&self, check: CheckCodeSender) {
        self.tell(self.phase(QrLoginPhase::EnterCheckCode));
        let mut running = self.logins.running.lock().unwrap();
        if running.attempt == self.name {
            running.check = Some(check);
        }
    }

    fn show_code(&self, code: &QrCodeData) {
        match modules(code) {
            Ok(code) => self.tell(QrLogin {
                code: Some(code),
                ..self.phase(QrLoginPhase::ShowCode)
            }),
            Err(error) => {
                tracing::error!(%error, "could not draw a sign-in code");
                self.cancel.cancel();
            }
        }
    }

    fn scanned_here(&self, progress: &QrProgress) {
        self.tell(QrLogin {
            check_code: Some(format!("{:02}", progress.check_code)),
            ..self.phase(QrLoginPhase::ShowCheckCode)
        });
    }

    fn login<Q>(&self, progress: LoginProgress<Q>, channel: impl FnOnce(Q)) {
        match progress {
            LoginProgress::Starting | LoginProgress::Done => {}
            LoginProgress::EstablishingSecureChannel(progress) => channel(progress),
            LoginProgress::WaitingForToken { user_code } => self.tell(QrLogin {
                user_code: Some(user_code),
                ..self.phase(QrLoginPhase::Approve)
            }),
            LoginProgress::SyncingSecrets => self.tell(self.phase(QrLoginPhase::Finishing)),
        }
    }

    /// What the user sees of a grant, whose approval page has to be one of
    /// the homeserver's: the other device named it.
    fn grant<Q>(
        &self,
        progress: GrantLoginProgress<Q>,
        pages: &ApprovalPages,
        channel: impl FnOnce(Q),
    ) -> Option<matrix_sdk::authentication::oauth::qrcode::ContinuationMessageSender> {
        match progress {
            GrantLoginProgress::Starting | GrantLoginProgress::Done => None,
            GrantLoginProgress::EstablishingSecureChannel(progress) => {
                channel(progress);
                None
            }
            GrantLoginProgress::WaitingForAuth {
                verification_uri,
                continuation_sender,
            } => {
                if !pages.may_be(&verification_uri) {
                    tracing::warn!("a new device named an approval page of another server");
                    pages
                        .refused
                        .store(true, std::sync::atomic::Ordering::SeqCst);
                    self.cancel.cancel();
                    return None;
                }
                self.tell(QrLogin {
                    approval_url: Some(verification_uri.into()),
                    ..self.phase(QrLoginPhase::Approve)
                });
                Some(continuation_sender)
            }
            GrantLoginProgress::SyncingSecrets => {
                self.tell(self.phase(QrLoginPhase::Finishing));
                None
            }
        }
    }

    /// Shows how the attempt ended, and hands that on as the command's own
    /// result.
    fn ended<T>(&self, result: std::result::Result<T, Failed>) -> Result<T> {
        match result {
            Ok(done) => {
                self.tell(self.phase(QrLoginPhase::Done));
                Ok(done)
            }
            Err(Failed { failure, error }) => {
                tracing::info!(?failure, %error, "a sign-in with a QR code failed");
                self.tell(QrLogin {
                    failure: Some(failure),
                    message: Some(error.message.clone()),
                    ..self.phase(QrLoginPhase::Failed)
                });
                Err(error)
            }
        }
    }
}

/// Why an attempt failed: for the user, and as the command's error.
pub(super) struct Failed {
    failure: QrLoginFailure,
    error: BackendError,
}

impl Failed {
    /// How long to wait if the homeserver refused only because there were too
    /// many requests.
    fn limited(&self) -> Option<Duration> {
        let refusal = self.error.matrix.as_ref()?;
        (refusal.errcode == "M_LIMIT_EXCEEDED").then(|| {
            refusal
                .retry_after_ms
                .map_or(Duration::from_secs(3), |wait| {
                    Duration::from_millis(wait.into()).max(LIMITED_AT_LEAST)
                })
        })
    }

    fn new(failure: QrLoginFailure, message: impl Into<String>) -> Self {
        let code = match failure {
            QrLoginFailure::Network => ErrorCode::Network,
            QrLoginFailure::Unsupported => ErrorCode::Unsupported,
            QrLoginFailure::NotACode
            | QrLoginFailure::SameSide
            | QrLoginFailure::WrongCheckCode => ErrorCode::BadRequest,
            QrLoginFailure::Other => ErrorCode::Internal,
            _ => ErrorCode::Cancelled,
        };
        Self {
            failure,
            error: BackendError::new(code, message),
        }
    }
}

impl From<BackendError> for Failed {
    fn from(error: BackendError) -> Self {
        let failure = match error.code {
            ErrorCode::Network | ErrorCode::Timeout => QrLoginFailure::Network,
            ErrorCode::Unsupported => QrLoginFailure::Unsupported,
            ErrorCode::Cancelled => QrLoginFailure::Cancelled,
            _ => QrLoginFailure::Other,
        };
        Self { failure, error }
    }
}

const CANCELLED: &str = "the sign-in was canceled";
const EXPIRED: &str = "the sign-in was not finished in time";
const STOPPED: &str = "the sign-in took too long, or the other device ended it";
const DECLINED: &str = "the sign-in was declined";
const WRONG_CHECK_CODE: &str = "the digits are not the ones the other device shows";
const NOT_A_CODE: &str = "this is not a code for signing in";
const UNSUPPORTED: &str = "the homeserver does not offer signing in with a QR code";

/// What an error of the connection between the devices says. `scanned` says
/// whether the code was scanned already: a mailbox that is gone before that
/// ran out, and one that is gone later was closed by the other device.
fn channel_failed(error: &SecureChannelError, scanned: bool) -> Failed {
    match error {
        SecureChannelError::InvalidCheckCode => {
            Failed::new(QrLoginFailure::WrongCheckCode, WRONG_CHECK_CODE)
        }
        SecureChannelError::InvalidIntent => Failed::new(
            QrLoginFailure::SameSide,
            "both devices show or scan a code of the same kind",
        ),
        SecureChannelError::UnsupportedQrCodeType => {
            Failed::new(QrLoginFailure::NotACode, NOT_A_CODE)
        }
        SecureChannelError::Cancelled => Failed::new(QrLoginFailure::Cancelled, CANCELLED),
        SecureChannelError::RendezvousChannel(error) if not_found(error) => gone(scanned),
        SecureChannelError::RendezvousChannel(error) => http_failed(error),
        // A message that does not decrypt: the other device wrote its last
        // word over one that was not read yet.
        _ => Failed::new(QrLoginFailure::Stopped, STOPPED),
    }
}

fn not_found(error: &HttpError) -> bool {
    error
        .as_client_api_error()
        .is_some_and(|error| error.status_code.as_u16() == 404)
}

fn gone(scanned: bool) -> Failed {
    if scanned {
        Failed::new(QrLoginFailure::Stopped, STOPPED)
    } else {
        Failed::new(QrLoginFailure::Expired, EXPIRED)
    }
}

fn http_failed(error: &HttpError) -> Failed {
    let error = crate::error::from_http(error);
    if error.matrix.is_some() {
        Failed {
            failure: QrLoginFailure::Other,
            error,
        }
    } else {
        Failed::from(error)
    }
}

fn reason_failed(reason: &LoginFailureReason) -> Failed {
    match reason {
        LoginFailureReason::AuthorizationExpired => Failed::new(QrLoginFailure::Expired, EXPIRED),
        LoginFailureReason::UnsupportedProtocol => unsupported(),
        LoginFailureReason::UserCancelled => Failed::new(QrLoginFailure::Stopped, STOPPED),
        reason => Failed::new(
            QrLoginFailure::Other,
            format!("the other device stopped the sign-in: {reason}"),
        ),
    }
}

fn login_failed(error: QRCodeLoginError, scanned: bool) -> Failed {
    match error {
        QRCodeLoginError::Cancelled => Failed::new(QrLoginFailure::Cancelled, CANCELLED),
        QRCodeLoginError::NotFound => gone(scanned),
        QRCodeLoginError::SecureChannel(error) => channel_failed(&error, scanned),
        QRCodeLoginError::LoginFailure { reason, .. } => reason_failed(&reason),
        QRCodeLoginError::OAuth(DeviceAuthorizationOAuthError::NoDeviceAuthorizationEndpoint) => {
            unsupported()
        }
        QRCodeLoginError::OAuth(error) => match error.as_request_token_error() {
            Some(DeviceCodeErrorResponseType::AccessDenied) => {
                Failed::new(QrLoginFailure::Declined, DECLINED)
            }
            Some(DeviceCodeErrorResponseType::ExpiredToken) => {
                Failed::new(QrLoginFailure::Expired, EXPIRED)
            }
            _ => Failed::new(
                QrLoginFailure::Other,
                format!("asking the homeserver for the session: {error}"),
            ),
        },
        QRCodeLoginError::ServerRefused(error) => match error.downcast::<BackendError>() {
            Ok(error) => Failed::from(*error),
            Err(error) => Failed::new(QrLoginFailure::Other, error.to_string()),
        },
        error => Failed::new(QrLoginFailure::Other, error.to_string()),
    }
}

fn grant_failed(error: QRCodeGrantLoginError, scanned: bool) -> Failed {
    match error {
        QRCodeGrantLoginError::Cancelled => Failed::new(QrLoginFailure::Cancelled, CANCELLED),
        QRCodeGrantLoginError::Declined => Failed::new(QrLoginFailure::Declined, DECLINED),
        QRCodeGrantLoginError::NotFound => gone(scanned),
        QRCodeGrantLoginError::InvalidCheckCode => {
            Failed::new(QrLoginFailure::WrongCheckCode, WRONG_CHECK_CODE)
        }
        QRCodeGrantLoginError::SecureChannel(error) => channel_failed(&error, scanned),
        QRCodeGrantLoginError::LoginFailure { reason } => reason_failed(&reason),
        QRCodeGrantLoginError::MissingSecretsBackup(_) => keys_missing(),
        QRCodeGrantLoginError::NoSupportedProtocols
        | QRCodeGrantLoginError::UnsupportedProtocol(_) => unsupported(),
        error => Failed::new(QrLoginFailure::Other, error.to_string()),
    }
}

fn keys_missing() -> Failed {
    Failed::new(
        QrLoginFailure::KeysMissing,
        "this device does not hold the account's keys: verify it first",
    )
}

/// The code as the UI draws it.
fn modules(code: &QrCodeData) -> Result<QrCode> {
    let code = qr_code_of(&code.to_bytes())
        .ok_or_else(|| BackendError::internal("a sign-in code does not fit a QR code"))?;
    Ok(QrCode {
        width: code.width() as u32,
        modules: code
            .to_colors()
            .iter()
            .map(|color| color.select('1', '0'))
            .collect(),
    })
}

/// The smallest QR code that holds `data` as bytes, which is how the other
/// device reads them, at the error correction the proposals ask for.
fn qr_code_of(data: &[u8]) -> Option<qrcode::QrCode> {
    use qrcode::{EcLevel, QrCode, Version, bits::Bits};
    (1..=40).find_map(|version| {
        let mut bits = Bits::new(Version::Normal(version));
        bits.push_byte_data(data).ok()?;
        bits.push_terminator(EcLevel::Q).ok()?;
        QrCode::with_bits(bits, EcLevel::Q).ok()
    })
}

/// What was scanned, when it is a code the other device (a new one, or one
/// that is signed in) would show.
fn scanned(data: &[u8], from: QrCodeIntent) -> std::result::Result<QrCodeData, Failed> {
    let code = QrCodeData::from_bytes(data)
        .map_err(|_| Failed::new(QrLoginFailure::NotACode, NOT_A_CODE))?;
    if code.intent() != from {
        return Err(Failed::new(
            QrLoginFailure::SameSide,
            match from {
                QrCodeIntent::Login => "this code is for a device that is not signed in yet",
                QrCodeIntent::Reciprocate => "this code is for a device that is signed in",
            },
        ));
    }
    Ok(code)
}

/// How the app presents itself to the homeserver's OAuth 2.0 server.
fn registration() -> Result<ClientRegistrationData> {
    let home = url::Url::parse("https://dirac.chat/").expect("a valid address");
    let metadata = ClientMetadata {
        client_name: Some(Localized::new("Dirac".to_owned(), [])),
        ..ClientMetadata::new(
            ApplicationType::Native,
            vec![OAuthGrantType::DeviceCode],
            Localized::new(home, []),
        )
    };
    Ok(Raw::new(&metadata)
        .context("naming the app to the homeserver")?
        .into())
}

/// Whether the homeserver's OAuth 2.0 server signs devices in for another
/// one, with sessions that last.
///
/// Those of Tuwunel do not: it signs the device out when a refresh token is
/// used a second time later than fifteen seconds after the first, which a
/// device whose connection was cut during a renewal has to do.
fn signs_in_lastingly(metadata: &AuthorizationServerMetadata) -> bool {
    let tuwunel = metadata.token_endpoint.path().contains("/_tuwunel/");
    !tuwunel
        && metadata
            .grant_types_supported
            .contains(&GrantType::DeviceCode)
        && metadata.device_authorization_endpoint.is_some()
}

/// What a homeserver offers for the sign-in with a QR code, asked with
/// `client`, which is signed in or not: the answer is for that side.
pub(super) async fn support(
    client: &Client,
) -> std::result::Result<Option<QrLoginSupport>, Failed> {
    if metadata(client).await?.is_none() {
        return Ok(None);
    }
    Ok(rendezvous(client).await?.map(|found| QrLoginSupport {
        show: found.version.is_some(),
    }))
}

/// The homeserver's OAuth 2.0 server, where it can sign devices in this way.
async fn metadata(
    client: &Client,
) -> std::result::Result<Option<AuthorizationServerMetadata>, Failed> {
    match client.oauth().server_metadata().await {
        Ok(metadata) => Ok(Some(metadata).filter(signs_in_lastingly)),
        Err(OAuthDiscoveryError::Http(error)) if !refused(&error) => Err(http_failed(&error)),
        Err(_) => Ok(None),
    }
}

/// Whether the homeserver answered that it does not have what was asked for,
/// rather than that it cannot say now.
fn refused(error: &HttpError) -> bool {
    error
        .as_client_api_error()
        .is_some_and(|error| error.status_code.is_client_error() && error.status_code != 429)
}

fn unsupported() -> Failed {
    Failed::new(QrLoginFailure::Unsupported, UNSUPPORTED)
}

struct Rendezvous {
    /// The kind of code this client can show.
    version: Option<CodeVersion>,
}

#[derive(Clone, Copy, PartialEq)]
enum CodeVersion {
    Msc4108,
    Msc4388,
}

impl CodeVersion {
    /// How long a code is shown before the next takes its place, unless the
    /// homeserver says how long its mailbox is there: a third of that, for the
    /// mailbox is for everything up to the last key, the user's approval
    /// included. Synapse keeps one of the older kind for a minute, and the
    /// newer kind is there for two at least.
    fn shown_for(self) -> Duration {
        match self {
            Self::Msc4108 => Duration::from_secs(20),
            Self::Msc4388 => Duration::from_secs(40),
        }
    }
}

/// The mailboxes the homeserver has for two devices to talk over. The newer
/// kind is preferred where both are there: it lasts longer.
async fn rendezvous(client: &Client) -> std::result::Result<Option<Rendezvous>, Failed> {
    let newer = match client
        .send(discover_rendezvous::msc4388::Request::new())
        .with_request_config(at_once())
        .await
    {
        Ok(answer) => Some(answer.create_available),
        Err(error) if refused(&error) => None,
        Err(error) => return Err(http_failed(&error)),
    };
    let older = async || {
        let versions = client
            .supported_versions()
            .await
            .map_err(|error| http_failed(&error))?;
        Ok::<_, Failed>(
            versions
                .features
                .iter()
                .any(|feature| feature.as_str() == "org.matrix.msc4108"),
        )
    };
    let version = if newer == Some(true) {
        Some(CodeVersion::Msc4388)
    } else if older().await? {
        Some(CodeVersion::Msc4108)
    } else {
        None
    };
    Ok((version.is_some() || newer.is_some()).then_some(Rendezvous { version }))
}

/// Where the user may be sent to approve a new device: to the homeserver's
/// own OAuth 2.0 server.
struct ApprovalPages {
    hosts: Vec<url::Origin>,
    refused: std::sync::atomic::AtomicBool,
}

impl ApprovalPages {
    fn of(metadata: &AuthorizationServerMetadata) -> Self {
        let hosts = [
            Some(&metadata.issuer),
            metadata.device_authorization_endpoint.as_ref(),
            Some(&metadata.authorization_endpoint),
            metadata.account_management_uri.as_ref(),
        ];
        Self {
            hosts: hosts.into_iter().flatten().map(url::Url::origin).collect(),
            refused: Default::default(),
        }
    }

    fn may_be(&self, page: &url::Url) -> bool {
        matches!(page.scheme(), "https" | "http") && self.hosts.contains(&page.origin())
    }
}

/// Runs `work` to its end while `progress` is told as it comes, and cancels
/// it once the window it runs for is gone.
async fn following<T, P>(
    work: impl Future<Output = T>,
    progress: impl futures_util::Stream<Item = P>,
    mut told: impl FnMut(
        P,
    )
        -> Option<matrix_sdk::authentication::oauth::qrcode::ContinuationMessageSender>,
    conn: &Connection,
    cancel: &CancellationToken,
) -> T {
    pin_mut!(work, progress);
    let mut more = true;
    loop {
        tokio::select! {
            biased;
            one = progress.next(), if more => match one {
                Some(one) => {
                    if let Some(go_on) = told(one) {
                        let _ = go_on.confirm().await;
                    }
                }
                None => more = false,
            },
            done = &mut work => return done,
            () = sleep(WINDOW_CHECK) => {
                if conn.is_closed() {
                    cancel.cancel();
                }
            }
        }
    }
}

/// The codes an attempt shows one after the other, of which one is scanned.
#[derive(Default)]
struct Codes {
    scanned: Option<usize>,
    cancels: Vec<CancellationToken>,
    /// The last one that was shown.
    shown: Option<usize>,
    /// How long each is shown, as the homeserver keeps their mailboxes.
    shown_for: Option<Duration>,
}

impl Codes {
    /// Ends those another took the place of, and with them the questions to
    /// the homeserver whether they were scanned.
    fn end_replaced(&self) {
        if self.scanned.is_none() {
            for cancel in &self.cancels[..self.shown.unwrap_or(0)] {
                cancel.cancel();
            }
        }
    }
}

/// One of them.
struct Code<'a> {
    attempt: &'a Attempt,
    codes: &'a Mutex<Codes>,
    number: usize,
    cancel: CancellationToken,
}

impl Code<'_> {
    /// `lifetime` is how long the homeserver keeps its mailbox.
    fn progress(&self, progress: GeneratedQrProgress, lifetime: Option<Duration>) {
        let mut codes = self.codes.lock().unwrap();
        match progress {
            GeneratedQrProgress::QrReady(code) => {
                if codes.scanned.is_none() {
                    codes.shown = codes.shown.max(Some(self.number));
                    codes.shown_for = lifetime.map(|lasts| (lasts / 3).min(LONGEST_SHOWN));
                    self.attempt.show_code(&code);
                }
            }
            GeneratedQrProgress::QrScanned(check) => {
                if codes.scanned.is_some() {
                    self.cancel.cancel();
                    return;
                }
                codes.scanned = Some(self.number);
                for (number, cancel) in codes.cancels.iter().enumerate() {
                    if number != self.number {
                        cancel.cancel();
                    }
                }
                self.attempt.scanned_there(check);
            }
        }
    }

    fn is_scanned(&self) -> bool {
        self.codes.lock().unwrap().scanned == Some(self.number)
    }
}

/// Shows one code after the other until one was scanned, and ends as the
/// sign-in with that one does. `run` makes one and sees it through.
async fn codes_in_turn<'a, T, F>(
    attempt: &'a Attempt,
    codes: &'a Mutex<Codes>,
    shown_for: Duration,
    run: impl Fn(Code<'a>) -> F,
) -> std::result::Result<T, Failed>
where
    F: Future<Output = (usize, std::result::Result<T, Failed>)>,
{
    let most = (SHOWN_FOR.as_secs() / shown_for.as_secs()) as usize;
    let mut made = 0;
    let mut shown = Duration::ZERO;
    let mut running = FuturesUnordered::new();
    loop {
        if made < most && shown < SHOWN_FOR && codes.lock().unwrap().scanned.is_none() {
            let cancel = attempt.cancel.child_token();
            codes.lock().unwrap().cancels.push(cancel.clone());
            running.push(run(Code {
                attempt,
                codes,
                number: made,
                cancel,
            }));
            made += 1;
        }
        if running.is_empty() {
            return Err(gone(false));
        }
        let mut waited = Duration::ZERO;
        'shown: loop {
            let shown_for = codes.lock().unwrap().shown_for.unwrap_or(shown_for);
            let due = shown_for.max(SHORTEST_SHOWN);
            let until = if waited < REPLACED_FOR {
                due.min(REPLACED_FOR)
            } else {
                due
            };
            if until <= waited {
                break;
            }
            let step = sleep(until - waited);
            pin_mut!(step);
            loop {
                let ended = tokio::select! {
                    ended = running.next() => ended,
                    () = &mut step => break,
                };
                let Some((number, result)) = ended else {
                    // Every code ran out at once: the next is due.
                    break 'shown;
                };
                let failed = match result {
                    Ok(done) => return Ok(done),
                    Err(failed) => failed,
                };
                let scanned = codes.lock().unwrap().scanned;
                if scanned == Some(number) || attempt.cancel.is_cancelled() {
                    return Err(failed);
                }
                // One that ran out unscanned or was replaced, or could not be
                // made while another is there to scan.
                let goes_on = made < most
                    && matches!(
                        failed.failure,
                        QrLoginFailure::Expired | QrLoginFailure::Cancelled
                    );
                if running.is_empty() {
                    if goes_on {
                        break 'shown;
                    }
                    return Err(failed);
                }
            }
            waited = until;
            if waited >= REPLACED_FOR {
                codes.lock().unwrap().end_replaced();
            }
        }
        shown += waited;
    }
}

/// Runs `ask` again while the homeserver refuses it for the number of
/// requests alone, for as long as someone waits gladly: a few codes in a row
/// may use up what it allows an address.
async fn patiently<T, F>(attempt: &Attempt, ask: impl Fn() -> F) -> std::result::Result<T, Failed>
where
    F: Future<Output = std::result::Result<T, Failed>>,
{
    let mut waited = Duration::ZERO;
    loop {
        let failed = match ask().await {
            Err(failed) => failed,
            done => return done,
        };
        let Some(wait) = failed.limited() else {
            return Err(failed);
        };
        waited += wait;
        if waited > LIMITED_FOR {
            return Err(failed);
        }
        tokio::select! {
            () = sleep(wait) => {}
            () = attempt.cancel.cancelled() => {
                return Err(Failed::new(QrLoginFailure::Cancelled, CANCELLED));
            }
        }
    }
}

impl Inner {
    /// Signs this device in with a QR code (see `auth.loginQr`).
    pub(super) async fn login_qr(
        self: &Arc<Self>,
        params: LoginQrParams,
        asker: &Asker,
    ) -> Result<LoggedIn> {
        let attempt = self.qr.start(params.attempt.clone());
        // Whoever ends the account ends the sign-in, and the other device
        // hears of it.
        let mut closing = self.closing.subscribe();
        let cancel = attempt.cancel.clone();
        let closed = async move {
            let _ = closing.wait_for(|how| *how != Closing::Open).await;
            cancel.cancel();
            std::future::pending::<()>().await;
        };
        let login = self.login_qr_as(&attempt, params, asker.connection());
        pin_mut!(login, closed);
        let result = match futures_util::future::select(login, closed).await {
            futures_util::future::Either::Left((result, _)) => result,
            futures_util::future::Either::Right(_) => unreachable!("it waits forever"),
        };
        attempt.ended(result)
    }

    async fn login_qr_as(
        self: &Arc<Self>,
        attempt: &Attempt,
        params: LoginQrParams,
        conn: &Connection,
    ) -> std::result::Result<LoggedIn, Failed> {
        {
            let _turn = self.lifecycle.lock().await;
            self.ready_for_login().await?;
        }
        let device_name = params.device_name.clone();
        let session = match &params.scanned {
            Some(data) => self.login_qr_scanned(attempt, data, conn).await?,
            None => self.login_qr_shown(attempt, &params.server, conn).await?,
        };
        attempt.tell(attempt.phase(QrLoginPhase::Finishing));
        let mut why = None;
        self.start_qr_session(session, device_name, &mut why)
            .await
            .map_err(|error| match why {
                // Said with what came of the session.
                Some(why) => Failed {
                    failure: login_failed(why, true).failure,
                    error,
                },
                None => Failed::from(error),
            })
    }

    async fn login_qr_scanned(
        &self,
        attempt: &Attempt,
        data: &[u8],
        conn: &Connection,
    ) -> std::result::Result<QrCodeSession, Failed> {
        let code = scanned(data, QrCodeIntent::Reciprocate)?;
        // The signed-in device's server: by name in one kind of code, by the
        // address its messages go over in the other, which then tells the
        // server to sign in at.
        let server = match code.intent_data() {
            QrCodeIntentData::Msc4108 { data, .. } => match data {
                matrix_sdk::authentication::oauth::qrcode::Msc4108IntentData::Reciprocate {
                    server_name,
                } => server_name.clone(),
                _ => return Err(Failed::new(QrLoginFailure::NotACode, NOT_A_CODE)),
            },
            QrCodeIntentData::Msc4388 { base_url, .. } => base_url.as_str().to_owned(),
        };
        let discovered = patiently(attempt, || self.discovered_for_qr(&server)).await?;
        let client = self.qr_client(&discovered).await?;
        let registration = registration()?;
        let oauth = client.oauth();
        let mut login = oauth.login_with_qr_code(Some(&registration)).scan(&code);
        login.cancelled_by(attempt.cancel.clone());
        let progress = login.subscribe_to_progress();
        following(
            login.into_session(may_sign_in),
            progress,
            |one| {
                attempt.login(one, |channel| attempt.scanned_here(&channel));
                None
            },
            conn,
            &attempt.cancel,
        )
        .await
        .map_err(|error| login_failed(error, true))
    }

    async fn login_qr_shown(
        &self,
        attempt: &Attempt,
        server: &str,
        conn: &Connection,
    ) -> std::result::Result<QrCodeSession, Failed> {
        let discovered = patiently(attempt, || self.discovered_for_qr(server)).await?;
        let asking = self.qr_client(&discovered).await?;
        let version = patiently(attempt, || rendezvous(&asking))
            .await?
            .and_then(|found| found.version)
            .ok_or_else(unsupported)?;
        let registration = registration()?;
        let codes = Mutex::default();
        codes_in_turn(
            attempt,
            &codes,
            version.shown_for(),
            async |code: Code<'_>| {
                let signing_in = async {
                    let client = self.qr_client(&discovered).await?;
                    let oauth = client.oauth();
                    let mut login = oauth.login_with_qr_code(Some(&registration)).generate();
                    login.with_msc4388(version == CodeVersion::Msc4388);
                    login.cancelled_by(code.cancel.clone());
                    let progress = login.subscribe_to_progress();
                    let lifetime = login.code_lifetime();
                    following(
                        login.into_session(may_sign_in),
                        progress,
                        |one| {
                            attempt.login(one, |channel| {
                                code.progress(channel, lifetime.get().copied());
                            });
                            None
                        },
                        conn,
                        &attempt.cancel,
                    )
                    .await
                    .map_err(|error| login_failed(error, code.is_scanned()))
                };
                (code.number, signing_in.await)
            },
        )
        .await
    }

    /// What `auth.discover` finds for the server, anew: the address the
    /// session is for is not taken from an old answer.
    async fn discovered_for_qr(
        &self,
        server: &str,
    ) -> std::result::Result<Arc<Discovered>, Failed> {
        self.discover(DiscoverParams {
            server: server.to_owned(),
            // Found out on its own for each kind of code.
            without_qr: Some(true),
        })
        .await?;
        Ok(self.discovered(server)?)
    }

    /// A client for one attempt, without stores: it is of no use after.
    async fn qr_client(&self, discovered: &Discovered) -> Result<Client> {
        let homeserver = discovered.base_url();
        let builder = Client::builder()
            .homeserver_url(homeserver)
            .request_config(at_once());
        #[cfg(not(target_family = "wasm"))]
        let builder = {
            crate::transport::check(homeserver)?;
            crate::transport::configure(builder, self.host.proxy())?
        };
        builder.build().await.context("signing in with a QR code")
    }
}

/// Whether the homeserver the other device named, which `client` is set to,
/// is one Dirac can sign in at, before anything is asked of it.
async fn may_sign_in(
    client: Client,
) -> std::result::Result<(), Box<dyn std::error::Error + Send + Sync>> {
    #[cfg(not(target_family = "wasm"))]
    crate::transport::check(client.homeserver().as_str())?;
    if !super::auth::can_sync_with(&client.available_sliding_sync_versions().await) {
        return Err(BackendError::unsupported(super::auth::NO_SLIDING_SYNC).into());
    }
    match metadata(&client).await {
        Ok(Some(_)) => Ok(()),
        Ok(None) => Err(unsupported().error.into()),
        Err(failed) => Err(failed.error.into()),
    }
}

impl Active {
    /// What this device can do to sign in another one.
    pub(super) async fn link_support(&self) -> Result<Option<QrLoginSupport>> {
        if !self.holds_identity().await {
            return Ok(None);
        }
        support(&self.client).await.map_err(|failed| failed.error)
    }

    /// Whether this device holds the keys the new one needs to be verified.
    async fn holds_identity(&self) -> bool {
        self.client
            .encryption()
            .cross_signing_status()
            .await
            .is_some_and(|status| status.is_complete())
    }

    /// Signs in a new device with a QR code (see `devices.link`).
    pub(super) async fn link_device(&self, params: LinkDeviceParams, asker: &Asker) -> Result<()> {
        let attempt = self.qr.start(params.attempt.clone());
        let result = self
            .link_device_as(&attempt, params, asker.connection())
            .await;
        attempt.ended(result)
    }

    async fn link_device_as(
        &self,
        attempt: &Attempt,
        params: LinkDeviceParams,
        conn: &Connection,
    ) -> std::result::Result<(), Failed> {
        let oauth = self.client.oauth();
        let code = params
            .scanned
            .as_deref()
            .map(|data| scanned(data, QrCodeIntent::Login))
            .transpose()?;
        if !self.holds_identity().await {
            return Err(keys_missing());
        }
        let metadata = metadata(&self.client).await?.ok_or_else(unsupported)?;
        let pages = ApprovalPages::of(&metadata);
        let result = if let Some(code) = code {
            let mut grant = oauth.grant_login_with_qr_code().scan(&code);
            grant.cancelled_by(attempt.cancel.clone());
            let progress = grant.subscribe_to_progress();
            following(
                grant.into_future(),
                progress,
                |one| attempt.grant(one, &pages, |channel| attempt.scanned_here(&channel)),
                conn,
                &attempt.cancel,
            )
            .await
            .map_err(|error| grant_failed(error, true))
        } else {
            self.link_shown(attempt, &pages, conn).await
        };
        if pages.refused.load(std::sync::atomic::Ordering::SeqCst) {
            return Err(Failed::new(
                QrLoginFailure::Other,
                "the new device named a page that is not the homeserver's",
            ));
        }
        result?;
        // The list of devices shows the new one at once.
        let _ = self.devices_changed.send(());
        Ok(())
    }

    async fn link_shown(
        &self,
        attempt: &Attempt,
        pages: &ApprovalPages,
        conn: &Connection,
    ) -> std::result::Result<(), Failed> {
        let version = patiently(attempt, || rendezvous(&self.client))
            .await?
            .and_then(|found| found.version)
            .ok_or_else(unsupported)?;
        let oauth = self.client.oauth();
        let codes = Mutex::default();
        codes_in_turn(
            attempt,
            &codes,
            version.shown_for(),
            async |code: Code<'_>| {
                let mut grant = oauth.grant_login_with_qr_code().generate();
                grant.with_msc4388(version == CodeVersion::Msc4388);
                grant.cancelled_by(code.cancel.clone());
                let progress = grant.subscribe_to_progress();
                let lifetime = grant.code_lifetime();
                let result = following(
                    grant.into_future(),
                    progress,
                    |one| {
                        attempt.grant(one, pages, |channel| {
                            code.progress(channel, lifetime.get().copied());
                        })
                    },
                    conn,
                    &attempt.cancel,
                )
                .await
                .map_err(|error| grant_failed(error, code.is_scanned()));
                (code.number, result)
            },
        )
        .await
    }
}

#[cfg(test)]
mod tests {
    use dirac_protocol::MatrixErrorInfo;

    use super::*;

    fn attempt(logins: &Arc<QrLogins>, name: &str) -> Attempt {
        logins.start(name.to_owned())
    }

    /// A code that nobody scans: it runs out, or is canceled.
    async fn unscanned(code: &Code<'_>, lasts: Duration) -> std::result::Result<u32, Failed> {
        tokio::select! {
            () = sleep(lasts) => Err(gone(false)),
            () = code.cancel.cancelled() => Err(Failed::new(QrLoginFailure::Cancelled, CANCELLED)),
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_code_that_was_replaced_still_works() {
        let logins = Arc::default();
        let attempt = attempt(&logins, "a");
        let codes = Mutex::default();
        let canceled = Mutex::new(Vec::new());
        // The second is scanned when the third is shown already.
        let done = codes_in_turn(
            &attempt,
            &codes,
            Duration::from_secs(20),
            async |code: Code<'_>| {
                let result = if code.number == 1 {
                    sleep(Duration::from_secs(30)).await;
                    code.codes.lock().unwrap().scanned = Some(1);
                    sleep(Duration::from_secs(300)).await;
                    Ok(7)
                } else {
                    unscanned(&code, Duration::from_secs(60)).await
                };
                if result.is_err() {
                    canceled.lock().unwrap().push(code.number);
                }
                (code.number, result)
            },
        )
        .await;
        assert_eq!(done.ok(), Some(7));
        assert_eq!(codes.lock().unwrap().cancels.len(), 3, "none once scanned");
        assert_eq!(*canceled.lock().unwrap(), [0, 2]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_code_is_shown_as_long_as_its_mailbox_allows() {
        let logins = Arc::default();
        let attempt = attempt(&logins, "a");
        let codes = Mutex::default();
        let begun = tokio::time::Instant::now();
        let told = Mutex::new(Vec::new());
        let tell = |what: &'static str, number: usize| {
            told.lock()
                .unwrap()
                .push((begun.elapsed().as_secs(), what, number));
        };
        let done = codes_in_turn(
            &attempt,
            &codes,
            Duration::from_secs(40),
            async |code: Code<'_>| {
                tell("made", code.number);
                {
                    let mut codes = code.codes.lock().unwrap();
                    codes.shown = Some(code.number);
                    codes.shown_for = Some(Duration::from_secs(100));
                }
                if code.number == 2 {
                    sleep(Duration::from_secs(1)).await;
                    return (2, Ok(7));
                }
                let result = unscanned(&code, Duration::from_secs(300)).await;
                tell("ended", code.number);
                (code.number, result)
            },
        )
        .await;
        assert_eq!(done.ok(), Some(7));
        assert_eq!(
            *told.lock().unwrap(),
            [
                (0, "made", 0),
                (100, "made", 1),
                (120, "ended", 0),
                (200, "made", 2)
            ]
        );
    }

    /// A code stays for a moment also where its homeserver gives it no time
    /// at all, and the sign-in can be ended meanwhile.
    #[test]
    fn a_code_without_a_lifetime_is_shown_for_a_moment() {
        let (done, ended) = std::sync::mpsc::channel();
        // In a thread of its own: a sign-in that never waits holds its own.
        std::thread::spawn(move || {
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .start_paused(true)
                .build()
                .unwrap();
            runtime.block_on(async {
                let logins = Arc::default();
                let attempt = attempt(&logins, "a");
                let codes = Mutex::default();
                let begun = tokio::time::Instant::now();
                let result = codes_in_turn(
                    &attempt,
                    &codes,
                    Duration::from_secs(40),
                    async |code: Code<'_>| {
                        code.codes.lock().unwrap().shown_for = Some(Duration::ZERO);
                        if code.number == 2 {
                            attempt.cancel.cancel();
                        }
                        let lasts = Duration::from_secs(60);
                        (code.number, unscanned(&code, lasts).await)
                    },
                )
                .await;
                let _ = done.send((result.is_err(), begun.elapsed()));
            });
        });
        assert_eq!(
            ended.recv_timeout(Duration::from_secs(20)),
            Ok((true, REPLACED_FOR + SHORTEST_SHOWN))
        );
    }

    #[tokio::test(start_paused = true)]
    async fn a_homeserver_that_limits_requests_is_asked_again() {
        let logins = Arc::default();
        let attempt = attempt(&logins, "a");
        let limited_for = |retry_after_ms: Option<u32>| {
            let mut failed = Failed::new(QrLoginFailure::Other, "limited");
            failed.error.matrix = Some(MatrixErrorInfo {
                errcode: "M_LIMIT_EXCEEDED".to_owned(),
                status: 429,
                retry_after_ms,
            });
            failed
        };
        let limited = || limited_for(None);
        // One that names no wait worth the name is asked a second later.
        let second = Duration::from_secs(1);
        assert_eq!(limited_for(Some(0)).limited(), Some(second));
        assert_eq!(limited_for(Some(2000)).limited(), Some(second * 2));
        let asked = std::sync::atomic::AtomicUsize::new(0);
        let ask = |refusals: usize| {
            let asked = &asked;
            move || {
                let number = asked.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                async move {
                    if number < refusals {
                        Err(limited())
                    } else {
                        Ok(7)
                    }
                }
            }
        };
        assert_eq!(patiently(&attempt, ask(3)).await.ok(), Some(7));
        assert!(patiently(&attempt, ask(usize::MAX)).await.is_err());
        let other = async || Err::<u32, _>(Failed::new(QrLoginFailure::Other, "broken"));
        let begun = tokio::time::Instant::now();
        assert!(patiently(&attempt, other).await.is_err());
        assert_eq!(begun.elapsed(), Duration::ZERO);
    }

    #[tokio::test(start_paused = true)]
    async fn codes_are_not_shown_for_ever() {
        let logins = Arc::default();
        let attempt = attempt(&logins, "a");
        let codes = Mutex::default();
        let begun = tokio::time::Instant::now();
        let ended = codes_in_turn(
            &attempt,
            &codes,
            Duration::from_secs(20),
            async |code: Code<'_>| (code.number, unscanned(&code, Duration::from_secs(60)).await),
        )
        .await;
        assert_eq!(ended.unwrap_err().failure, QrLoginFailure::Expired);
        let took = begun.elapsed();
        assert!(took >= SHOWN_FOR && took < SHOWN_FOR + Duration::from_secs(60));
    }

    #[tokio::test(start_paused = true)]
    async fn a_code_that_cannot_be_made_is_told_unless_another_is_shown() {
        let logins = Arc::default();
        let refused = || Failed::new(QrLoginFailure::Other, "limited");
        let first = attempt(&logins, "a");
        let codes = Mutex::default();
        let ended: std::result::Result<u32, _> = codes_in_turn(
            &first,
            &codes,
            Duration::from_secs(20),
            async |code: Code<'_>| (code.number, Err(refused())),
        )
        .await;
        assert_eq!(ended.unwrap_err().failure, QrLoginFailure::Other);

        // The second is refused while the first is there, which is scanned.
        let second = attempt(&logins, "b");
        let codes = Mutex::default();
        let ended = codes_in_turn(
            &second,
            &codes,
            Duration::from_secs(20),
            async |code: Code<'_>| {
                if code.number > 0 {
                    return (code.number, Err(refused()));
                }
                sleep(Duration::from_secs(50)).await;
                code.codes.lock().unwrap().scanned = Some(0);
                (0, Ok(7))
            },
        )
        .await;
        assert_eq!(ended.ok(), Some(7));
    }

    #[tokio::test]
    async fn a_word_about_one_attempt_does_not_touch_another() {
        let cancel = |attempt: &str| QrCancelParams {
            attempt: attempt.to_owned(),
        };
        let logins: Arc<QrLogins> = Arc::default();
        let first = attempt(&logins, "a");
        let second = attempt(&logins, "b");
        assert!(first.cancel.is_cancelled(), "the next ends the one before");
        logins.cancel(cancel("a"));
        assert!(!second.cancel.is_cancelled());
        first.tell(first.phase(QrLoginPhase::Failed));
        let shown = logins.state.get().unwrap();
        assert_eq!(shown.attempt, "b");
        assert_eq!(shown.phase, QrLoginPhase::Starting);
        logins.cancel(cancel("b"));
        assert!(second.cancel.is_cancelled());
        // One whose cancel overtook it.
        logins.cancel(cancel("c"));
        assert!(attempt(&logins, "c").cancel.is_cancelled());
        assert!(!attempt(&logins, "d").cancel.is_cancelled());
    }

    #[test]
    fn a_code_is_the_smallest_that_holds_its_bytes() {
        let data: Vec<u8> = (0..=255).cycle().take(150).collect();
        let code = qr_code_of(&data).unwrap();
        let width = code.width();
        let colors = code.to_colors();
        let mut picture = rqrr::PreparedImage::prepare_from_greyscale(
            (width + 8) * 4,
            (width + 8) * 4,
            |x, y| {
                let (x, y) = (x / 4, y / 4);
                let inside = (4..width + 4).contains(&x) && (4..width + 4).contains(&y);
                match inside && colors[(y - 4) * width + x - 4] == qrcode::Color::Dark {
                    true => 0,
                    false => 255,
                }
            },
        );
        let mut read = Vec::new();
        picture.detect_grids()[0].decode_to(&mut read).unwrap();
        assert_eq!(read, data);
        assert!(qr_code_of(&vec![0; 5000]).is_none());
    }
}
