//! Questions the backend puts to the user in the middle of a command.
//!
//! A command that needs the user partway through sends `ask` with the ID of
//! the request it belongs to, and waits for the UI's `answer`. An answer of
//! `null` means the user gave up, and the command fails `cancelled`. The
//! backend sends `unask` when it no longer needs an answer it asked for (the
//! command found its way without it), and the UI closes what it showed.

use serde::{Deserialize, Serialize, de::DeserializeOwned};
#[cfg(feature = "ts")]
use ts_rs::TS;

#[cfg(feature = "ts")]
use crate::typescript::Collector;
use crate::{common::Json, envelope::AskKind};

/// One kind of question: what the backend sends with it, and what the UI
/// answers.
#[cfg(feature = "ts")]
pub trait AskDef {
    const KIND: AskKind;
    type Data: Serialize + DeserializeOwned + TS + 'static;
    type Answer: Serialize + DeserializeOwned + TS + 'static;
}

/// One kind of question: what the backend sends with it, and what the UI
/// answers.
#[cfg(not(feature = "ts"))]
pub trait AskDef {
    const KIND: AskKind;
    type Data: Serialize + DeserializeOwned + 'static;
    type Answer: Serialize + DeserializeOwned + 'static;
}

/// The homeserver wants the user to prove who they are, or to agree to
/// something, before it does what the command asked (user-interactive
/// authentication: registration, signing devices out, resetting the
/// account's identity, resetting the password).
pub struct UiaQuestion;

impl AskDef for UiaQuestion {
    const KIND: AskKind = AskKind::Uia;
    type Data = UiaAsk;
    type Answer = UiaAnswer;
}

/// Something to approve on a web page the homeserver names, such as a reset
/// of the account's identity in the settings of an OAuth 2.0 account. The
/// backend withdraws the question (`unask`) once it sees the approval, or
/// takes the answer as the user's word that they approved.
pub struct ApproveQuestion;

impl AskDef for ApproveQuestion {
    const KIND: AskKind = AskKind::Approve;
    type Data = ApproveAsk;
    type Answer = Approved;
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct UiaAsk {
    /// The ways through, each a list of stages to complete in order. Any one
    /// flow will do.
    pub flows: Vec<Vec<String>>,
    /// The stages the user has completed so far.
    pub completed: Vec<String>,
    /// What the homeserver says about each stage, by stage: the public key
    /// of `m.login.recaptcha`, the policies of `m.login.terms`.
    pub params: std::collections::BTreeMap<String, Json>,
    /// Why the homeserver did not accept the last answer, or why sending
    /// the email for `m.login.email.identity` failed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub error: Option<UiaError>,
    /// The page on the homeserver where the user can complete each stage
    /// themselves, by stage: the way through for single sign-on and for any
    /// stage the UI cannot do itself. Answer `fallback` once it is done.
    /// Empty when the homeserver gave no session to name on such a page.
    pub fallback: std::collections::BTreeMap<String, String>,
    /// Where the link of `m.login.email.identity` went, once it was sent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub email_sent_to: Option<String>,
    /// The homeserver's name for this round of questions, if it gave one.
    /// With `completed`, it tells a question asked again from a new one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub session: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct UiaError {
    pub errcode: String,
    pub message: String,
    /// How long the homeserver asks to wait before the next attempt, when it
    /// said so: it limits how often it sends its email.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub retry_after_ms: Option<u32>,
}

/// One step through the homeserver's questions. `Debug` leaves the secrets
/// out; see `redact`.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(tag = "stage")]
pub enum UiaAnswer {
    /// The account's password. The backend names the account.
    #[serde(rename = "m.login.password")]
    Password { password: String },
    #[serde(rename = "m.login.registration_token")]
    RegistrationToken { token: String },
    /// What the reCAPTCHA widget returned.
    #[serde(rename = "m.login.recaptcha")]
    Recaptcha { response: String },
    /// The user accepted the policies in `params`.
    #[serde(rename = "m.login.terms")]
    Terms,
    #[serde(rename = "m.login.dummy")]
    Dummy,
    /// With `sendTo`: send the homeserver's link to that address (again).
    /// Without: the user followed the link, go on. The backend asks again,
    /// with `emailSentTo`, once the link is on its way.
    #[serde(rename = "m.login.email.identity")]
    Email {
        #[serde(default, rename = "sendTo", skip_serializing_if = "Option::is_none")]
        #[cfg_attr(feature = "ts", ts(optional))]
        send_to: Option<String>,
    },
    /// The user completed a stage on its page in `fallback`.
    #[serde(rename = "fallback")]
    Fallback,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct ApproveAsk {
    pub url: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct Approved {}

/// Every kind of question, for the generated TypeScript.
#[cfg(feature = "ts")]
pub(crate) fn collect(collector: &mut Collector) -> Vec<(&'static str, String, String)> {
    fn one<A: AskDef>(collector: &mut Collector) -> (&'static str, String, String) {
        use ts_rs::TypeVisitor;
        collector.visit::<A::Data>();
        collector.visit::<A::Answer>();
        let name = match A::KIND {
            AskKind::Uia => "uia",
            AskKind::Approve => "approve",
        };
        (
            name,
            <A::Data as TS>::name(collector.cfg()),
            <A::Answer as TS>::name(collector.cfg()),
        )
    }
    vec![
        one::<UiaQuestion>(collector),
        one::<ApproveQuestion>(collector),
    ]
}
