//! `Debug` for the types that carry a password, a login token or another
//! answer the user gave, without it: anything that ever logs one of them
//! must not write the secret out.

use std::fmt;

use crate::{
    ask::UiaAnswer,
    auth::{LoginPasswordParams, LoginTokenParams, RegisterParams, ResetPasswordParams},
    crypto::{
        EnableRecoveryParams, ExportKeysParams, ExportedKeys, ImportKeysParams, RecoverParams,
        RecoveryKey, ResetIdentityParams,
    },
    envelope::{Down, Up},
    qr::{LinkDeviceParams, LoginQrParams, QrCheckCodeParams, QrLogin},
    settings::{
        AccountSettings, OfferSettingsParams, OfferedSetting, SetSettingsParams, SettingChange,
        SettingsOf, SettingsOffered,
    },
    verification::{QrCode, ScanVerificationParams},
};

const HIDDEN: &str = "<redacted>";

/// Whether an optional secret is there, without it.
fn hidden<T>(value: &Option<T>) -> Option<&'static str> {
    value.as_ref().map(|_| HIDDEN)
}

impl fmt::Debug for LoginPasswordParams {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LoginPasswordParams")
            .field("server", &self.server)
            .field("user", &self.user)
            .field("password", &HIDDEN)
            .field("device_name", &self.device_name)
            .finish()
    }
}

impl fmt::Debug for LoginTokenParams {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LoginTokenParams")
            .field("server", &self.server)
            .field("token", &HIDDEN)
            .field("device_name", &self.device_name)
            .finish()
    }
}

impl fmt::Debug for RegisterParams {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RegisterParams")
            .field("server", &self.server)
            .field("username", &self.username)
            .field("password", &HIDDEN)
            .field("device_name", &self.device_name)
            .finish()
    }
}

impl fmt::Debug for ResetPasswordParams {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ResetPasswordParams")
            .field("server", &self.server)
            .field("email", &self.email)
            .field("new_password", &HIDDEN)
            .finish()
    }
}

impl fmt::Debug for UiaAnswer {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            UiaAnswer::Password { .. } => f
                .debug_struct("Password")
                .field("password", &HIDDEN)
                .finish(),
            UiaAnswer::RegistrationToken { .. } => f
                .debug_struct("RegistrationToken")
                .field("token", &HIDDEN)
                .finish(),
            UiaAnswer::Recaptcha { .. } => f
                .debug_struct("Recaptcha")
                .field("response", &HIDDEN)
                .finish(),
            UiaAnswer::Terms => f.write_str("Terms"),
            UiaAnswer::Dummy => f.write_str("Dummy"),
            UiaAnswer::Email { send_to } => {
                f.debug_struct("Email").field("send_to", send_to).finish()
            }
            UiaAnswer::Fallback => f.write_str("Fallback"),
        }
    }
}

impl fmt::Debug for RecoverParams {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RecoverParams")
            .field("key", &HIDDEN)
            .finish()
    }
}

impl fmt::Debug for EnableRecoveryParams {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("EnableRecoveryParams")
            .field("passphrase", &hidden(&self.passphrase))
            .finish()
    }
}

impl fmt::Debug for RecoveryKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RecoveryKey")
            .field("recovery_key", &HIDDEN)
            .field("change", &self.change)
            .finish()
    }
}

impl fmt::Debug for ResetIdentityParams {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ResetIdentityParams")
            .field("passphrase", &hidden(&self.passphrase))
            .field("only_if_damaged", &self.only_if_damaged)
            .field("first_setup", &self.first_setup)
            .finish()
    }
}

impl fmt::Debug for ExportKeysParams {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ExportKeysParams")
            .field("passphrase", &HIDDEN)
            .field("into", &self.into)
            .finish()
    }
}

impl fmt::Debug for ExportedKeys {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ExportedKeys")
            .field("data", &hidden(&self.data))
            .finish()
    }
}

impl fmt::Debug for ImportKeysParams {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ImportKeysParams")
            .field("passphrase", &HIDDEN)
            .field("file", &self.file)
            .finish()
    }
}

impl fmt::Debug for QrCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("QrCode")
            .field("width", &self.width)
            .field("modules", &HIDDEN)
            .finish()
    }
}

impl fmt::Debug for ScanVerificationParams {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ScanVerificationParams")
            .field("flow_id", &self.flow_id)
            .field("data", &HIDDEN)
            .finish()
    }
}

impl fmt::Debug for QrLogin {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("QrLogin")
            .field("attempt", &self.attempt)
            .field("phase", &self.phase)
            .field("code", &self.code)
            .field("check_code", &hidden(&self.check_code))
            .field("user_code", &hidden(&self.user_code))
            .field("approval_url", &hidden(&self.approval_url))
            .field("failure", &self.failure)
            .field("message", &self.message)
            .finish()
    }
}

impl fmt::Debug for LoginQrParams {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LoginQrParams")
            .field("attempt", &self.attempt)
            .field("server", &self.server)
            .field("scanned", &hidden(&self.scanned))
            .field("device_name", &self.device_name)
            .finish()
    }
}

impl fmt::Debug for LinkDeviceParams {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LinkDeviceParams")
            .field("attempt", &self.attempt)
            .field("scanned", &hidden(&self.scanned))
            .finish()
    }
}

impl fmt::Debug for QrCheckCodeParams {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("QrCheckCodeParams")
            .field("attempt", &self.attempt)
            .field("code", &HIDDEN)
            .finish()
    }
}

// Settings: what the user chose is theirs, and a keyword is in the name of
// its entry, so names go as well.

impl fmt::Debug for SettingChange {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SettingChange")
            .field("change", &HIDDEN)
            .finish()
    }
}

impl fmt::Debug for SetSettingsParams {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SetSettingsParams")
            .field("changes", &self.changes.len())
            .finish()
    }
}

impl fmt::Debug for OfferedSetting {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("OfferedSetting")
            .field("offered", &HIDDEN)
            .finish()
    }
}

impl fmt::Debug for OfferSettingsParams {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("OfferSettingsParams")
            .field("part", &self.part)
            .field("values", &self.values.len())
            .field("later", &self.later)
            .finish()
    }
}

impl fmt::Debug for SettingsOffered {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SettingsOffered")
            .field("outcome", &self.outcome)
            .field("differs", &self.differs.len())
            .finish()
    }
}

impl fmt::Debug for SettingsOf {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SettingsOf")
            .field("values", &self.values.len())
            .field("kept", &self.kept)
            .field("state", &self.state)
            .field("differs", &self.differs.len())
            .field("careful", &self.careful)
            .field("locked", &self.locked)
            .field("waiting", &self.waiting)
            .field("problem", &self.problem)
            .field("note", &self.note)
            .finish()
    }
}

impl fmt::Debug for AccountSettings {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AccountSettings")
            .field("you", &self.you)
            .field("you_private", &self.you_private)
            .field("account", &self.account)
            .field("account_private", &self.account_private)
            .field("keywords", &HIDDEN)
            .finish()
    }
}

impl fmt::Debug for Up {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Up::Req {
                id,
                account,
                method,
                ..
            } => f
                .debug_struct("Req")
                .field("id", id)
                .field("account", account)
                .field("method", method)
                .field("params", &HIDDEN)
                .finish(),
            Up::Sub {
                id,
                account,
                stream,
                params,
                ..
            } => f
                .debug_struct("Sub")
                .field("id", id)
                .field("account", account)
                .field("stream", stream)
                .field("params", params)
                .finish(),
            Up::Unsub { id } => f.debug_struct("Unsub").field("id", id).finish(),
            Up::Answer { id, .. } => f
                .debug_struct("Answer")
                .field("id", id)
                .field("result", &HIDDEN)
                .finish(),
        }
    }
}

impl fmt::Debug for Down {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Down::Res {
                id,
                ok,
                result,
                error,
            } => f
                .debug_struct("Res")
                .field("id", id)
                .field("ok", ok)
                .field("result", &hidden(result))
                .field("error", error)
                .finish(),
            // A stream's data can be a call's message to its widget, with an
            // OpenID or LiveKit token in it.
            Down::Snap { sub, seq, .. } => f
                .debug_struct("Snap")
                .field("sub", sub)
                .field("seq", seq)
                .field("data", &HIDDEN)
                .finish(),
            Down::Diff { sub, seq, ops } => f
                .debug_struct("Diff")
                .field("sub", sub)
                .field("seq", seq)
                .field("ops", &ops.len())
                .field("each", &HIDDEN)
                .finish(),
            Down::End { sub, error } => f
                .debug_struct("End")
                .field("sub", sub)
                .field("error", error)
                .finish(),
            Down::Ask {
                id,
                req,
                kind,
                data,
            } => f
                .debug_struct("Ask")
                .field("id", id)
                .field("req", req)
                .field("kind", kind)
                .field("data", data)
                .finish(),
            Down::Unask { id } => f.debug_struct("Unask").field("id", id).finish(),
            Down::Working { id } => f.debug_struct("Working").field("id", id).finish(),
            Down::Event { account, kind, .. } => f
                .debug_struct("Event")
                .field("account", account)
                .field("kind", kind)
                .field("data", &HIDDEN)
                .finish(),
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn secrets_stay_out_of_debug() {
        let secret = "correct horse battery staple";
        let shown = [
            format!(
                "{:?}",
                LoginPasswordParams {
                    server: "example.org".into(),
                    user: "someone".into(),
                    password: secret.into(),
                    device_name: None,
                }
            ),
            format!(
                "{:?}",
                LoginTokenParams {
                    server: "example.org".into(),
                    token: secret.into(),
                    device_name: None,
                }
            ),
            format!(
                "{:?}",
                RegisterParams {
                    server: "example.org".into(),
                    username: "someone".into(),
                    password: secret.into(),
                    device_name: None,
                }
            ),
            format!(
                "{:?}",
                ResetPasswordParams {
                    server: "example.org".into(),
                    email: "someone@example.org".into(),
                    new_password: secret.into(),
                }
            ),
            format!(
                "{:?}",
                UiaAnswer::Password {
                    password: secret.into()
                }
            ),
            format!(
                "{:?}",
                UiaAnswer::RegistrationToken {
                    token: secret.into()
                }
            ),
            format!(
                "{:?}",
                UiaAnswer::Recaptcha {
                    response: secret.into()
                }
            ),
            format!(
                "{:?}",
                Up::Answer {
                    id: 1,
                    result: json!({ "stage": "m.login.password", "password": secret }),
                }
            ),
            format!(
                "{:?}",
                Up::Req {
                    id: 2,
                    account: None,
                    sign_in: None,
                    method: "auth.loginPassword".into(),
                    params: json!({ "password": secret }),
                }
            ),
            format!("{:?}", RecoverParams { key: secret.into() }),
            // A keyword, in the name of its entry and as a value.
            format!(
                "{:?}",
                SetSettingsParams {
                    changes: vec![SettingChange {
                        key: format!("keyword:{secret}"),
                        value: json!(secret),
                        age: 0,
                    }],
                    later: false,
                }
                .changes
            ),
            format!(
                "{:?}",
                OfferSettingsParams {
                    part: crate::settings::SettingsPart::AccountPrivate,
                    values: vec![OfferedSetting {
                        key: format!("keyword:{secret}"),
                        value: json!(secret),
                        chosen: true,
                        age: None,
                    }],
                    later: false,
                }
                .values
            ),
            format!(
                "{:?}",
                AccountSettings {
                    keywords: vec![secret.into()],
                    account_private: SettingsOf {
                        values: [("keywordMatch".to_owned(), json!(secret))].into(),
                        differs: vec![format!("keyword:{secret}")],
                        ..Default::default()
                    },
                    ..Default::default()
                }
            ),
            format!(
                "{:?}",
                EnableRecoveryParams {
                    passphrase: Some(secret.into())
                }
            ),
            format!(
                "{:?}",
                RecoveryKey {
                    recovery_key: secret.into(),
                    change: None,
                }
            ),
            format!(
                "{:?}",
                ResetIdentityParams {
                    passphrase: Some(secret.into()),
                    only_if_damaged: false,
                    first_setup: None,
                }
            ),
            format!(
                "{:?}",
                ExportKeysParams {
                    passphrase: secret.into(),
                    into: None,
                }
            ),
            format!(
                "{:?}",
                ExportedKeys {
                    data: Some(secret.into()),
                }
            ),
            format!(
                "{:?}",
                ImportKeysParams {
                    passphrase: secret.into(),
                    file: crate::media::FileRef { id: "keys".into() },
                }
            ),
            format!("{:?}", Down::ok(3, json!({ "recoveryKey": secret }))),
            format!(
                "{:?}",
                Down::Snap {
                    sub: 4,
                    seq: 0,
                    partial: false,
                    data: json!({ "t": "toWidget", "message":
                        format!(r#"{{"response":{{"access_token":"{secret}"}}}}"#) }),
                }
            ),
            format!(
                "{:?}",
                Down::Diff {
                    sub: 4,
                    seq: 1,
                    ops: vec![json!({ "token": secret })],
                }
            ),
            format!(
                "{:?}",
                Down::Event {
                    account: None,
                    kind: "kind".into(),
                    data: json!({ "token": secret }),
                }
            ),
            format!(
                "{:?}",
                QrCode {
                    width: 25,
                    modules: secret.into(),
                }
            ),
            format!(
                "{:?}",
                ScanVerificationParams {
                    flow_id: "flow".into(),
                    data: secret.into(),
                }
            ),
            format!(
                "{:?}",
                QrLogin {
                    attempt: "attempt".into(),
                    phase: crate::qr::QrLoginPhase::Approve,
                    code: Some(QrCode {
                        width: 25,
                        modules: secret.into(),
                    }),
                    check_code: Some(secret.into()),
                    user_code: Some(secret.into()),
                    approval_url: Some(format!("https://example.org/link?code={secret}")),
                    failure: None,
                    message: None,
                }
            ),
            format!(
                "{:?}",
                LoginQrParams {
                    attempt: "attempt".into(),
                    server: "example.org".into(),
                    scanned: Some(secret.into()),
                    device_name: None,
                }
            ),
            format!(
                "{:?}",
                LinkDeviceParams {
                    attempt: "attempt".into(),
                    scanned: Some(secret.into()),
                }
            ),
            format!(
                "{:?}",
                QrCheckCodeParams {
                    attempt: "attempt".into(),
                    code: secret.into(),
                }
            ),
        ];
        for shown in shown {
            assert!(!shown.contains(secret), "{shown}");
            assert!(shown.contains(HIDDEN), "{shown}");
        }
    }
}
