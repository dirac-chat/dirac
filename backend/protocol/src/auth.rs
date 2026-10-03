//! Login and logout. Every `auth.*` command runs on a pending account from
//! `accounts.beginLogin`, except `auth.logout`.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DiscoverParams {
    /// What the user typed: a server name, a URL or an MXID.
    pub server: String,
}

/// What a homeserver offers, gathered before login.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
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
    #[ts(optional)]
    pub sso: Option<SsoInfo>,
    /// Whether the server delegates authentication to an OAuth 2.0 server.
    pub oauth: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SsoInfo {
    pub providers: Vec<SsoProvider>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SsoProvider {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub icon: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub brand: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct LoginPasswordParams {
    /// The server to log in to, as it was given to `auth.discover`.
    pub server: String,
    /// A localpart, an MXID, or an email address.
    pub user: String,
    pub password: String,
    /// The device's display name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub device_name: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SsoUrlParams {
    /// The server to log in to, as it was given to `auth.discover`.
    pub server: String,
    /// Where the homeserver sends the browser back to, with a `loginToken`.
    pub redirect_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub idp_id: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SsoUrl {
    pub url: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct LoginTokenParams {
    /// The server to log in to, as it was given to `auth.discover`.
    pub server: String,
    pub token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub device_name: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct LoginSsoParams {
    /// The server to log in to, as it was given to `auth.discover`.
    pub server: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub idp_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub device_name: Option<String>,
}

/// The result of a successful login: the account's permanent key.
#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct LoggedIn {
    /// The MXID, which replaces the pending key from here on.
    pub account: String,
    pub device_id: String,
}
