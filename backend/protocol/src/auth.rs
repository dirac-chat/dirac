//! Login, registration and logout. Every `auth.*` command runs on a pending
//! account from `accounts.beginLogin`, except `auth.logout`.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
#[cfg(feature = "ts")]
use ts_rs::TS;

use crate::common::Json;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct DiscoverParams {
    /// What the user typed: a server name, a URL or an MXID.
    pub server: String,
    /// True: whether the homeserver offers the sign-in with a QR code is not
    /// asked, and `qrLogin` is left out. For a caller that knows it or does
    /// not need it: Continuwuity counts the question as it does a login.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub without_qr: Option<bool>,
}

/// What a homeserver offers, gathered before login.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct ServerInfo {
    /// The client-server API base URL after discovery.
    pub base_url: String,
    pub versions: Vec<String>,
    /// Whether the server offers simplified sliding sync, which the backend
    /// requires.
    pub sliding_sync: bool,
    pub password_login: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub sso: Option<SsoInfo>,
    /// Whether the server delegates authentication to an OAuth 2.0 server.
    pub oauth: bool,
    /// Set where a device that is signed in can sign this one in with a QR
    /// code (`auth.loginQr`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub qr_login: Option<crate::qr::QrLoginSupport>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct SsoInfo {
    pub providers: Vec<SsoProvider>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct SsoProvider {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub icon: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub brand: Option<String>,
}

/// `Debug` leaves the secrets out; see `redact`.
#[derive(Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct LoginPasswordParams {
    /// The server to log in to, as it was given to `auth.discover`.
    pub server: String,
    /// A localpart, an MXID, or an email address.
    pub user: String,
    pub password: String,
    /// The device's display name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub device_name: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct SsoUrlParams {
    /// The server to log in to, as it was given to `auth.discover`.
    pub server: String,
    /// Where the homeserver sends the browser back to, with a `loginToken`.
    pub redirect_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub idp_id: Option<String>,
    /// What the user came for, which the homeserver may show; logging in
    /// when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub action: Option<SsoAction>,
}

/// Why the user goes through single sign-on.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum SsoAction {
    Login,
    Register,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct SsoUrl {
    pub url: String,
}

/// `Debug` leaves the secrets out; see `redact`.
#[derive(Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct LoginTokenParams {
    /// The server to log in to, as it was given to `auth.discover`.
    pub server: String,
    pub token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub device_name: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct LoginSsoParams {
    /// The server to log in to, as it was given to `auth.discover`.
    pub server: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub idp_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub action: Option<SsoAction>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub device_name: Option<String>,
}

/// The result of a successful login: the account's permanent key.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct LoggedIn {
    /// The MXID, which replaces the pending key from here on; or, when
    /// `switched`, the key of the account this device had already.
    pub account: String,
    /// This device's session of the account; empty when `switched` to an
    /// account whose device is not known yet.
    pub device_id: String,
    /// The account was signed in on this device already, as another of its
    /// accounts: the session the login made was ended, the pending account
    /// stays a blank login, and the UI goes to the existing account.
    #[serde(default)]
    pub switched: bool,
    /// When `switched`: the homeserver could not yet be told to end the
    /// session the login made. The backend tries again each time it
    /// starts; until then the account lists a device nobody uses.
    #[serde(default)]
    pub session_left: bool,
    /// The homeserver authenticated the ended account's user. The new
    /// session is still staged on the pending account.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub recovery: Option<crate::accounts::ResumeLogin>,
}

/// The result of a registration.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct Registered {
    /// The new account's MXID: the account's key from here on when
    /// `signed_in`.
    pub account: String,
    /// Whether the homeserver logged in to the new account, which it may
    /// decline to do. Without it, the user logs in next.
    pub signed_in: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub device_id: Option<String>,
    /// As for a login: the account was signed in on this device already,
    /// and the registration's session was ended.
    #[serde(default)]
    pub switched: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct RegisterFlowsParams {
    /// The server to register on, as it was given to `auth.discover`.
    pub server: String,
}

/// Whether, and how, a homeserver takes new accounts.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct RegisterFlows {
    pub status: RegistrationStatus,
    /// The ways through, each a list of stages, while `open`. A form asks
    /// up front for what the stages need, such as a registration token or
    /// an email address; `auth.register` asks for the rest.
    pub flows: Vec<Vec<String>>,
    /// What the homeserver says about each stage, by stage, such as the
    /// policies of `m.login.terms`.
    pub params: BTreeMap<String, Json>,
    /// While `limited`: how long to wait before trying again, if the
    /// homeserver said.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub retry_after_ms: Option<u32>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum RegistrationStatus {
    /// It takes new accounts through `flows`.
    Open,
    /// It takes none, or only through single sign-on.
    Disabled,
    /// It limits how often it is asked; try again later.
    Limited,
    /// It refused the question.
    Invalid,
}

/// `Debug` leaves the secrets out; see `redact`.
#[derive(Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct RegisterParams {
    /// The server to register on, as it was given to `auth.discover`.
    pub server: String,
    /// The localpart of the new MXID.
    pub username: String,
    pub password: String,
    /// The device's display name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub device_name: Option<String>,
}

/// `Debug` leaves the secrets out; see `redact`.
#[derive(Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct ResetPasswordParams {
    /// The account's server, as it was given to `auth.discover`.
    pub server: String,
    /// An address the account has, where the homeserver mails its link.
    pub email: String,
    pub new_password: String,
}
