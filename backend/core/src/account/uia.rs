//! User-interactive authentication: a request the homeserver answers with
//! questions (`401` and a list of flows) before it does what was asked. The
//! questions go to the user through the protocol's `ask` (see
//! `dirac_protocol::ask`), and the request is sent again with each answer
//! until the homeserver accepts it, refuses it outright, or the user gives
//! up.

use std::{collections::BTreeMap, future::Future};

use dirac_protocol::{
    BackendError,
    ask::{UiaAnswer, UiaAsk, UiaError, UiaQuestion},
};
use matrix_sdk::{
    Client, HttpError,
    ruma::{
        ClientSecret, OwnedClientSecret, OwnedSessionId, UInt,
        api::client::{
            account::{
                request_password_change_token_via_email, request_registration_token_via_email,
            },
            uiaa::{
                AuthData, Dummy, FallbackAcknowledgement, MatrixUserIdentifier, Password,
                ReCaptcha, RegistrationToken, Terms, ThirdpartyIdCredentials, UiaaInfo,
                UserIdentifier,
            },
        },
    },
};

use crate::{
    conn::Asker,
    error::{IntoBackendError, Result},
};

/// How one attempt at a request went, short of success.
pub(crate) enum Refusal {
    /// The homeserver has questions first.
    Questions(UiaaInfo),
    /// Anything else: the command fails with it.
    Failed(BackendError),
}

impl Refusal {
    pub fn from_sdk(error: matrix_sdk::Error) -> Self {
        match error.as_uiaa_response() {
            Some(info) => Refusal::Questions(info.clone()),
            None => Refusal::Failed(error.into_backend_error()),
        }
    }

    pub fn from_http(error: HttpError) -> Self {
        match error.as_uiaa_response() {
            Some(info) => Refusal::Questions(info.clone()),
            None => Refusal::Failed(error.into_backend_error()),
        }
    }
}

/// Where the link of an `m.login.email.identity` stage is requested: the
/// homeserver has an endpoint for each purpose.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum EmailPurpose {
    Register,
    ResetPassword,
}

/// The `m.login.email.identity` stage: the homeserver mails a link, and the
/// session it opened stands for the address once the user followed it.
struct EmailLink {
    /// Sends the request for the link; it needs no session.
    client: Client,
    purpose: EmailPurpose,
    client_secret: OwnedClientSecret,
    /// The homeserver's session for the address the link went to, with it.
    sent: Option<(OwnedSessionId, String)>,
    attempts: u32,
}

/// Answers a homeserver's questions on behalf of one command.
pub(crate) struct Uia<'a> {
    asker: &'a Asker,
    /// The homeserver's base URL, which the pages of the fallback are on.
    homeserver: url::Url,
    /// Who `m.login.password` names: the account, or the address of a
    /// password reset.
    identity: Option<UserIdentifier>,
    email: Option<EmailLink>,
}

impl<'a> Uia<'a> {
    pub fn new(asker: &'a Asker, homeserver: url::Url) -> Self {
        Self {
            asker,
            homeserver,
            identity: None,
            email: None,
        }
    }

    /// Who the password stage names.
    pub fn identity(mut self, identity: UserIdentifier) -> Self {
        self.identity = Some(identity);
        self
    }

    /// Makes the email stage possible, sending its requests through
    /// `client`.
    pub fn email(mut self, client: Client, purpose: EmailPurpose) -> Self {
        self.email = Some(EmailLink {
            client,
            purpose,
            client_secret: ClientSecret::new(),
            sent: None,
            attempts: 0,
        });
        self
    }

    /// Sends the email of the stage now, before the homeserver asks for it:
    /// a password reset has nothing else to begin with. Fails as the
    /// homeserver refused it.
    pub async fn send_email_first(&mut self, address: &str) -> Result<()> {
        self.send_email(address).await
    }

    /// Sends the request, first without an answer and then with each answer
    /// the user gives, until the homeserver accepts or refuses it. Fails
    /// `cancelled` when the user gives up.
    pub async fn run<T, F, Fut>(self, mut request: F) -> Result<T>
    where
        F: FnMut(Option<AuthData>) -> Fut,
        Fut: Future<Output = std::result::Result<T, Refusal>>,
    {
        let info = match request(None).await {
            Ok(done) => return Ok(done),
            Err(Refusal::Failed(error)) => return Err(error),
            Err(Refusal::Questions(info)) => info,
        };
        self.run_after(info, |auth| request(Some(auth))).await
    }

    /// Like `run`, for a request the homeserver has already answered with
    /// `info`: the user is asked first.
    pub async fn run_after<T, F, Fut>(mut self, mut info: UiaaInfo, mut request: F) -> Result<T>
    where
        F: FnMut(AuthData) -> Fut,
        Fut: Future<Output = std::result::Result<T, Refusal>>,
    {
        loop {
            let auth = self.answer(&info).await?;
            info = match request(auth).await {
                Ok(done) => return Ok(done),
                Err(Refusal::Failed(error)) => return Err(error),
                Err(Refusal::Questions(info)) => info,
            };
        }
    }

    /// Asks the user until there is an answer to send.
    async fn answer(&mut self, info: &UiaaInfo) -> Result<AuthData> {
        let mut error = info.auth_error.as_ref().map(|error| UiaError {
            errcode: error.kind.errcode().to_string(),
            message: error.message.clone(),
        });
        loop {
            let ask = self.question(info, error.take());
            match self.asker.ask::<UiaQuestion>(&ask).await? {
                UiaAnswer::Email {
                    send_to: Some(address),
                } => {
                    if let Err(failure) = self.send_email(&address).await {
                        error = Some(UiaError {
                            errcode: failure
                                .matrix
                                .map(|matrix| matrix.errcode)
                                .unwrap_or_else(|| "M_UNKNOWN".to_owned()),
                            message: failure.message,
                        });
                    }
                }
                answer => match self.auth_data(answer, info.session.clone()) {
                    Ok(auth) => return Ok(auth),
                    Err(failure) => error = Some(failure),
                },
            }
        }
    }

    fn question(&self, info: &UiaaInfo, error: Option<UiaError>) -> UiaAsk {
        let params: BTreeMap<String, serde_json::Value> = info
            .params
            .as_ref()
            .and_then(|params| serde_json::from_str(params.get()).ok())
            .unwrap_or_default();
        let mut fallback = BTreeMap::new();
        if let Some(session) = &info.session {
            for stage in info.flows.iter().flat_map(|flow| &flow.stages) {
                let stage = stage.as_str();
                let mut url = self.homeserver.clone();
                url.set_path(&format!(
                    "{}/_matrix/client/v3/auth/{stage}/fallback/web",
                    self.homeserver.path().trim_end_matches('/')
                ));
                url.query_pairs_mut()
                    .clear()
                    .append_pair("session", session);
                fallback.insert(stage.to_owned(), url.to_string());
            }
        }
        UiaAsk {
            flows: info
                .flows
                .iter()
                .map(|flow| flow.stages.iter().map(|s| s.as_str().to_owned()).collect())
                .collect(),
            completed: info
                .completed
                .iter()
                .map(|s| s.as_str().to_owned())
                .collect(),
            params,
            error,
            fallback,
            email_sent_to: self
                .email
                .as_ref()
                .and_then(|email| email.sent.as_ref())
                .map(|(_, address)| address.clone()),
        }
    }

    /// The answer as the homeserver takes it, or why it cannot be sent.
    fn auth_data(
        &self,
        answer: UiaAnswer,
        session: Option<String>,
    ) -> std::result::Result<AuthData, UiaError> {
        let unable = |message: &str| UiaError {
            errcode: "M_UNRECOGNIZED".to_owned(),
            message: message.to_owned(),
        };
        Ok(match answer {
            UiaAnswer::Password { password } => {
                let identity = self
                    .identity
                    .clone()
                    .ok_or_else(|| unable("nobody for the password to name here"))?;
                let mut auth = Password::new(identity, password);
                auth.session = session;
                AuthData::Password(auth)
            }
            UiaAnswer::RegistrationToken { token } => {
                let mut auth = RegistrationToken::new(token.trim().to_owned());
                auth.session = session;
                AuthData::RegistrationToken(auth)
            }
            UiaAnswer::Recaptcha { response } => {
                let mut auth = ReCaptcha::new(response);
                auth.session = session;
                AuthData::ReCaptcha(auth)
            }
            UiaAnswer::Terms => {
                let mut auth = Terms::new();
                auth.session = session;
                AuthData::Terms(auth)
            }
            UiaAnswer::Dummy => {
                let mut auth = Dummy::new();
                auth.session = session;
                AuthData::Dummy(auth)
            }
            UiaAnswer::Email { send_to: None } => {
                let email = self
                    .email
                    .as_ref()
                    .ok_or_else(|| unable("no email can be sent here"))?;
                let (sid, _) = email
                    .sent
                    .clone()
                    .ok_or_else(|| unable("no email was sent yet"))?;
                // The type has no constructor; its JSON form is the spec's.
                serde_json::from_value(serde_json::json!({
                    "type": "m.login.email.identity",
                    "threepid_creds": ThirdpartyIdCredentials::new(sid, email.client_secret.clone()),
                    "session": session,
                }))
                .map_err(|e| unable(&e.to_string()))?
            }
            // Taken care of before it comes here.
            UiaAnswer::Email { send_to: Some(_) } => {
                return Err(unable("sending the email is not an answer"));
            }
            UiaAnswer::Fallback => {
                let session = session
                    .ok_or_else(|| unable("the homeserver gave no session to go on with"))?;
                AuthData::FallbackAcknowledgement(FallbackAcknowledgement::new(session))
            }
        })
    }

    /// Has the homeserver mail its link to `address`.
    async fn send_email(&mut self, address: &str) -> Result<()> {
        let email = self
            .email
            .as_mut()
            .ok_or_else(|| BackendError::unsupported("no email can be sent here"))?;
        let address = address.trim().to_owned();
        // A new address starts over; the same one is asked again, which the
        // homeserver takes as a request to send the link once more.
        if email
            .sent
            .as_ref()
            .is_some_and(|(_, sent)| *sent != address)
        {
            email.client_secret = ClientSecret::new();
            email.attempts = 0;
        }
        email.attempts += 1;
        let attempt = UInt::from(email.attempts);
        let secret = email.client_secret.clone();
        let sent = match email.purpose {
            EmailPurpose::Register => email
                .client
                .send(request_registration_token_via_email::v3::Request::new(
                    secret,
                    address.clone(),
                    attempt,
                ))
                .await
                .map(|response| response.sid),
            EmailPurpose::ResetPassword => email
                .client
                .send(request_password_change_token_via_email::v3::Request::new(
                    secret,
                    address.clone(),
                    attempt,
                ))
                .await
                .map(|response| response.sid),
        };
        let sid = sent.map_err(IntoBackendError::into_backend_error)?;
        email.sent = Some((sid, address));
        Ok(())
    }
}

impl super::Active {
    /// The homeserver's questions for a command of this account, answered by
    /// its user; the password stage names the account.
    pub(crate) fn uia<'a>(&self, asker: &'a Asker) -> Uia<'a> {
        Uia::new(asker, self.client.homeserver()).identity(UserIdentifier::Matrix(
            MatrixUserIdentifier::new(self.user_id.to_string()),
        ))
    }
}
