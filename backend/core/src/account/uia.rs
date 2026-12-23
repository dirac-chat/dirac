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

use super::auth::at_once;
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

/// The stage an answer is for, as the homeserver names it; none for the
/// confirmation that a stage was done on its page, which names no stage.
fn stage_of(answer: &UiaAnswer) -> Option<&'static str> {
    Some(match answer {
        UiaAnswer::Password { .. } => "m.login.password",
        UiaAnswer::RegistrationToken { .. } => "m.login.registration_token",
        UiaAnswer::Recaptcha { .. } => "m.login.recaptcha",
        UiaAnswer::Terms => "m.login.terms",
        UiaAnswer::Dummy => "m.login.dummy",
        UiaAnswer::Email { .. } => "m.login.email.identity",
        UiaAnswer::Fallback => return None,
    })
}

/// Whether `stage` is one the homeserver is waiting for: a stage, not yet
/// completed, of a flow that every completed stage belongs to.
const EMAIL_STAGE: &str = "m.login.email.identity";

fn outstanding(info: &UiaaInfo, stage: &str) -> bool {
    let completed: Vec<&str> = info.completed.iter().map(|s| s.as_str()).collect();
    !completed.contains(&stage)
        && info.flows.iter().any(|flow| {
            let stages: Vec<&str> = flow.stages.iter().map(|s| s.as_str()).collect();
            stages.contains(&stage) && completed.iter().all(|done| stages.contains(done))
        })
}

/// One answer as it went to the homeserver, to tell whether the homeserver
/// asks the same again.
struct Sent {
    session: Option<String>,
    completed: Vec<String>,
    stage: Option<&'static str>,
}

impl Sent {
    fn of(info: &UiaaInfo, stage: Option<&'static str>) -> Self {
        let mut completed: Vec<String> = info
            .completed
            .iter()
            .map(|s| s.as_str().to_owned())
            .collect();
        completed.sort();
        Self {
            session: info.session.clone(),
            completed,
            stage,
        }
    }

    /// How `info` asks again what this answered, with nothing new done.
    fn asked_again(&self, info: &UiaaInfo) -> Option<Again> {
        let again = Self::of(info, self.stage);
        (again.completed == self.completed).then_some(if again.session == self.session {
            Again::Same
        } else {
            Again::NewSession
        })
    }
}

/// A question that comes again with nothing new done.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Again {
    /// In the session it was answered in: the answer was not taken.
    Same,
    /// In another session: the one it was answered in may have run out.
    NewSession,
}

/// How often in a row a stage the user has nothing to put in is asked again
/// under a new session before the command ends. A session runs out once, not
/// each time: a homeserver that opens a new one for every answer would go
/// round without end.
const NEW_SESSIONS: u32 = 3;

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
    ///
    /// A stage the user has nothing to put in (`m.login.dummy`, accepting
    /// the terms) that the homeserver asks for again, with nothing else
    /// done since, ends the command with what the homeserver said: sending
    /// the same again would go round without end. Under a new session it is
    /// answered again, a few times in a row at most (`NEW_SESSIONS`). Any
    /// other stage asked again goes back to the user, with the homeserver's
    /// complaint.
    pub async fn run_after<T, F, Fut>(mut self, mut info: UiaaInfo, mut request: F) -> Result<T>
    where
        F: FnMut(AuthData) -> Fut,
        Fut: Future<Output = std::result::Result<T, Refusal>>,
    {
        let mut new_sessions = 0;
        loop {
            let (auth, stage) = self.answer(&info).await?;
            let sent = Sent::of(&info, stage);
            info = match request(auth).await {
                Ok(done) => return Ok(done),
                Err(Refusal::Failed(error)) => return Err(error),
                Err(Refusal::Questions(info)) => info,
            };
            let nothing_to_put_in = matches!(sent.stage, Some("m.login.dummy" | "m.login.terms"));
            new_sessions = match sent.asked_again(&info).filter(|_| nothing_to_put_in) {
                Some(Again::NewSession) if new_sessions < NEW_SESSIONS => new_sessions + 1,
                Some(_) => return Err(not_taken(&info, sent.stage.unwrap_or_default())),
                None => 0,
            };
        }
    }

    /// Asks the user until there is an answer to send, and says which stage
    /// it is for.
    async fn answer(&mut self, info: &UiaaInfo) -> Result<(AuthData, Option<&'static str>)> {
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
                    // No mail for a stage the homeserver is not asking for.
                    if !outstanding(info, EMAIL_STAGE) {
                        error = Some(UiaError {
                            errcode: "M_UNRECOGNIZED".to_owned(),
                            message: format!("the homeserver is not asking for {EMAIL_STAGE} now"),
                        });
                        continue;
                    }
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
                answer => {
                    let stage = stage_of(&answer);
                    match self.auth_data(info, answer) {
                        Ok(auth) => return Ok((auth, stage)),
                        Err(failure) => error = Some(failure),
                    }
                }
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
            session: info.session.clone(),
        }
    }

    /// The answer as the homeserver takes it, or why it cannot be sent:
    /// among others, an answer for a stage the homeserver is not waiting
    /// for.
    fn auth_data(
        &self,
        info: &UiaaInfo,
        answer: UiaAnswer,
    ) -> std::result::Result<AuthData, UiaError> {
        let unable = |message: &str| UiaError {
            errcode: "M_UNRECOGNIZED".to_owned(),
            message: message.to_owned(),
        };
        if let Some(stage) = stage_of(&answer)
            && !outstanding(info, stage)
        {
            return Err(unable(&format!(
                "the homeserver is not asking for {stage} now"
            )));
        }
        let session = info.session.clone();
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
            // Someone waits on the form for these: a limit the homeserver
            // sets is theirs to see at once.
            EmailPurpose::Register => email
                .client
                .send(request_registration_token_via_email::v3::Request::new(
                    secret,
                    address.clone(),
                    attempt,
                ))
                .with_request_config(at_once())
                .await
                .map(|response| response.sid),
            EmailPurpose::ResetPassword => email
                .client
                .send(request_password_change_token_via_email::v3::Request::new(
                    secret,
                    address.clone(),
                    attempt,
                ))
                .with_request_config(at_once())
                .await
                .map(|response| response.sid),
        };
        let sid = sent.map_err(IntoBackendError::into_backend_error)?;
        email.sent = Some((sid, address));
        Ok(())
    }
}

/// Why a command ends when the homeserver asks again for a stage the user
/// had nothing to put in.
fn not_taken(info: &UiaaInfo, stage: &str) -> BackendError {
    match &info.auth_error {
        Some(error) => BackendError {
            matrix: Some(dirac_protocol::MatrixErrorInfo {
                errcode: error.kind.errcode().to_string(),
                status: 401,
                retry_after_ms: None,
            }),
            ..BackendError::new(
                dirac_protocol::ErrorCode::Matrix,
                format!("the homeserver did not take {stage}: {}", error.message),
            )
        },
        None => BackendError::internal(format!(
            "the homeserver asked for {stage} again without saying why"
        )),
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

#[cfg(test)]
mod tests {
    use std::{future::ready, sync::Arc};

    use dirac_protocol::{Down, ErrorCode};
    use serde_json::{Value, json};
    use tokio::sync::mpsc;

    use super::*;
    use crate::Connection;

    fn questions(
        stages: &[&str],
        completed: &[&str],
        session: Option<&str>,
        error: bool,
    ) -> UiaaInfo {
        let mut info =
            json!({ "flows": [{ "stages": stages }], "completed": completed, "params": {} });
        if let Some(session) = session {
            info["session"] = json!(session);
        }
        if error {
            info["errcode"] = json!("M_FORBIDDEN");
            info["error"] = json!("Not this time");
        }
        serde_json::from_value(info).unwrap()
    }

    fn ui() -> (Arc<Connection>, mpsc::UnboundedReceiver<Down>) {
        let (sent, received) = mpsc::unbounded_channel();
        let conn = Connection::new(Arc::new(move |down| {
            let _ = sent.send(down);
        }));
        (conn, received)
    }

    async fn next_question(received: &mut mpsc::UnboundedReceiver<Down>) -> (u32, Value) {
        match received.recv().await {
            Some(Down::Ask { id, data, .. }) => (id, data),
            other => panic!("expected a question, got {other:?}"),
        }
    }

    fn homeserver() -> url::Url {
        "https://example.org".parse().unwrap()
    }

    #[tokio::test]
    async fn a_dummy_stage_asked_again_ends_the_command() {
        let (conn, mut received) = ui();
        let asker = Asker::new(conn.clone(), 1);
        let mut sent = 0;
        let run = Uia::new(&asker, homeserver()).run_after(
            questions(&["m.login.dummy"], &[], Some("s"), false),
            |_| {
                sent += 1;
                ready(Err::<(), _>(Refusal::Questions(questions(
                    &["m.login.dummy"],
                    &[],
                    Some("s"),
                    true,
                ))))
            },
        );
        let answering = async {
            let (id, _) = next_question(&mut received).await;
            conn.answer(id, json!({ "stage": "m.login.dummy" }));
        };
        let (result, ()) = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            tokio::join!(run, answering)
        })
        .await
        .expect("the dummy stage was put to the user again");
        let error = result.unwrap_err();
        assert_eq!(sent, 1, "the same answer went again");
        assert_eq!(error.code, ErrorCode::Matrix);
        assert_eq!(error.matrix.unwrap().errcode, "M_FORBIDDEN");
        // Nothing more was asked.
        assert!(!matches!(received.try_recv(), Ok(Down::Ask { .. })));
    }

    /// A homeserver that opens a new session for every answer: each question
    /// is a new one to the page, which answers it without the user, so only
    /// the command can end this.
    #[tokio::test]
    async fn a_dummy_stage_asked_again_under_new_sessions_ends_the_command() {
        let (conn, mut received) = ui();
        let asker = Asker::new(conn.clone(), 1);
        let mut sent = 0;
        let run = Uia::new(&asker, homeserver()).run_after(
            questions(&["m.login.dummy"], &[], Some("s0"), false),
            |_| {
                sent += 1;
                let session = format!("s{sent}");
                ready(Err::<(), _>(Refusal::Questions(questions(
                    &["m.login.dummy"],
                    &[],
                    Some(&session),
                    false,
                ))))
            },
        );
        let answering = async {
            for _ in 0..50 {
                let (id, _) = next_question(&mut received).await;
                conn.answer(id, json!({ "stage": "m.login.dummy" }));
            }
        };
        let result = tokio::select! {
            result = run => result,
            () = answering => panic!("the stage was asked again without end"),
        };
        assert!(result.is_err());
        // One session that ran out is not the end of it.
        assert_eq!(sent, 4);
    }

    #[tokio::test]
    async fn a_dummy_stage_that_moves_the_flow_on_is_answered_again_later() {
        let (conn, mut received) = ui();
        let asker = Asker::new(conn.clone(), 1);
        let mut sent = 0;
        let run = Uia::new(&asker, homeserver()).run_after(
            questions(&["m.login.dummy", "m.login.terms"], &[], Some("s"), false),
            |_| {
                sent += 1;
                ready(match sent {
                    1 => Err(Refusal::Questions(questions(
                        &["m.login.dummy", "m.login.terms"],
                        &["m.login.dummy"],
                        Some("s"),
                        false,
                    ))),
                    _ => Ok(()),
                })
            },
        );
        let answering = async {
            let (id, _) = next_question(&mut received).await;
            conn.answer(id, json!({ "stage": "m.login.dummy" }));
            let (id, data) = next_question(&mut received).await;
            assert_eq!(data["completed"], json!(["m.login.dummy"]));
            assert_eq!(data["session"], json!("s"));
            conn.answer(id, json!({ "stage": "m.login.terms" }));
        };
        let (result, ()) = tokio::join!(run, answering);
        result.unwrap();
        assert_eq!(sent, 2);
    }

    #[tokio::test]
    async fn an_answer_for_a_stage_nobody_asked_for_is_not_sent() {
        let (conn, mut received) = ui();
        let asker = Asker::new(conn.clone(), 1);
        let mut sent = Vec::new();
        let run = Uia::new(&asker, homeserver()).run_after(
            questions(&["m.login.registration_token"], &[], Some("s"), false),
            |auth| {
                sent.push(serde_json::to_value(&auth).unwrap());
                ready(Ok(()))
            },
        );
        let answering = async {
            let (id, _) = next_question(&mut received).await;
            conn.answer(id, json!({ "stage": "m.login.dummy" }));
            let (id, data) = next_question(&mut received).await;
            assert_eq!(data["error"]["errcode"], "M_UNRECOGNIZED", "{data}");
            conn.answer(
                id,
                json!({ "stage": "m.login.registration_token", "token": "abc" }),
            );
        };
        let (result, ()) = tokio::join!(run, answering);
        result.unwrap();
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0]["type"], "m.login.registration_token");
    }

    #[tokio::test]
    async fn a_wrong_password_is_asked_for_again_with_the_reason() {
        let (conn, mut received) = ui();
        let asker = Asker::new(conn.clone(), 1);
        let mut sent = Vec::new();
        let run = Uia::new(&asker, homeserver())
            .identity(UserIdentifier::Matrix(MatrixUserIdentifier::new(
                "@someone:example.org".to_owned(),
            )))
            .run_after(
                questions(&["m.login.password"], &[], Some("s"), false),
                |auth| {
                    sent.push(serde_json::to_value(&auth).unwrap());
                    ready(match sent.len() {
                        1 => Err(Refusal::Questions(questions(
                            &["m.login.password"],
                            &[],
                            Some("s"),
                            true,
                        ))),
                        _ => Ok(()),
                    })
                },
            );
        let answering = async {
            let (id, data) = next_question(&mut received).await;
            assert!(data["error"].is_null());
            conn.answer(
                id,
                json!({ "stage": "m.login.password", "password": "first" }),
            );
            let (id, data) = next_question(&mut received).await;
            assert_eq!(data["error"]["errcode"], "M_FORBIDDEN");
            conn.answer(
                id,
                json!({ "stage": "m.login.password", "password": "second" }),
            );
        };
        let (result, ()) = tokio::join!(run, answering);
        result.unwrap();
        assert_eq!(sent.len(), 2);
        assert_eq!(sent[1]["password"], "second");
        assert_eq!(sent[1]["session"], "s");
    }

    /// A homeserver that knows its versions and answers everything else
    /// with a limit of a minute. Returns its address.
    async fn limiting_homeserver() -> url::Url {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                tokio::spawn(async move {
                    let mut request = Vec::new();
                    let mut buffer = [0; 4096];
                    while !request.windows(4).any(|w| w == b"\r\n\r\n") {
                        match socket.read(&mut buffer).await {
                            Ok(0) | Err(_) => return,
                            Ok(read) => request.extend_from_slice(&buffer[..read]),
                        }
                    }
                    let head = String::from_utf8_lossy(&request);
                    let (status, body) = if head.contains("/_matrix/client/versions") {
                        ("200 OK", r#"{"versions":["v1.11"]}"#)
                    } else {
                        (
                            "429 Too Many Requests",
                            r#"{"errcode":"M_LIMIT_EXCEEDED","error":"Slow down","retry_after_ms":60000}"#,
                        )
                    };
                    let response = format!(
                        "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = socket.write_all(response.as_bytes()).await;
                });
            }
        });
        format!("http://{address}").parse().unwrap()
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_limited_email_request_answers_at_once() {
        let homeserver = limiting_homeserver().await;
        let client = Client::builder()
            .homeserver_url(homeserver.as_str())
            .build()
            .await
            .unwrap();
        let (conn, _received) = ui();
        let asker = Asker::new(conn, 1);
        let mut uia = Uia::new(&asker, homeserver).email(client, EmailPurpose::Register);
        let sent = tokio::time::timeout(
            std::time::Duration::from_secs(10),
            uia.send_email_first("someone@example.org"),
        )
        .await
        .expect("the request waited out the limit");
        let error = sent.unwrap_err();
        let matrix = error.matrix.expect("the homeserver's error");
        assert_eq!(matrix.errcode, "M_LIMIT_EXCEEDED");
        assert_eq!(matrix.retry_after_ms, Some(60_000));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn no_mail_goes_for_a_stage_nobody_asked_for() {
        // Any mail request would come back limited, and say so.
        let homeserver = limiting_homeserver().await;
        let client = Client::builder()
            .homeserver_url(homeserver.as_str())
            .build()
            .await
            .unwrap();
        let (conn, mut received) = ui();
        let asker = Asker::new(conn.clone(), 1);
        let mut sent = Vec::new();
        let run = Uia::new(&asker, homeserver)
            .email(client, EmailPurpose::Register)
            .run_after(
                questions(&["m.login.registration_token"], &[], Some("s"), false),
                |auth| {
                    sent.push(serde_json::to_value(&auth).unwrap());
                    ready(Ok(()))
                },
            );
        let answering = async {
            let (id, _) = next_question(&mut received).await;
            conn.answer(
                id,
                json!({ "stage": "m.login.email.identity", "sendTo": "someone@example.org" }),
            );
            let (id, data) = next_question(&mut received).await;
            assert_eq!(data["error"]["errcode"], "M_UNRECOGNIZED", "{data}");
            assert!(data["emailSentTo"].is_null(), "{data}");
            conn.answer(
                id,
                json!({ "stage": "m.login.registration_token", "token": "abc" }),
            );
        };
        let (result, ()) = tokio::time::timeout(std::time::Duration::from_secs(10), async {
            tokio::join!(run, answering)
        })
        .await
        .expect("the command finished");
        result.unwrap();
        assert_eq!(sent.len(), 1);
    }

    #[tokio::test]
    async fn the_password_stage_of_a_reset_names_the_address() {
        let (conn, mut received) = ui();
        let asker = Asker::new(conn.clone(), 1);
        let mut sent = Vec::new();
        let run = Uia::new(&asker, homeserver())
            .identity(UserIdentifier::Email(
                matrix_sdk::ruma::api::client::uiaa::EmailUserIdentifier::new(
                    "someone@example.org".to_owned(),
                ),
            ))
            .run_after(
                questions(
                    &["m.login.email.identity", "m.login.password"],
                    &["m.login.email.identity"],
                    Some("s"),
                    false,
                ),
                |auth| {
                    sent.push(serde_json::to_value(&auth).unwrap());
                    ready(Ok(()))
                },
            );
        let answering = async {
            let (id, _) = next_question(&mut received).await;
            conn.answer(
                id,
                json!({ "stage": "m.login.password", "password": "new" }),
            );
        };
        let (result, ()) = tokio::join!(run, answering);
        result.unwrap();
        assert_eq!(
            sent[0]["identifier"],
            json!({ "type": "m.id.thirdparty", "medium": "email", "address": "someone@example.org" })
        );
    }

    #[tokio::test]
    async fn the_user_giving_up_ends_the_command() {
        let (conn, mut received) = ui();
        let asker = Asker::new(conn.clone(), 1);
        let run = Uia::new(&asker, homeserver())
            .run_after(questions(&["m.login.terms"], &[], Some("s"), false), |_| {
                ready(Ok::<(), Refusal>(()))
            });
        let answering = async {
            let (id, _) = next_question(&mut received).await;
            conn.answer(id, Value::Null);
        };
        let (result, ()) = tokio::join!(run, answering);
        assert_eq!(result.unwrap_err().code, ErrorCode::Cancelled);
    }
}
