//! `Debug` for the types that carry a password, a login token or another
//! answer the user gave, without it: anything that ever logs one of them
//! must not write the secret out.

use std::fmt;

use crate::{
    ask::UiaAnswer,
    auth::{LoginPasswordParams, LoginTokenParams, RegisterParams, ResetPasswordParams},
    envelope::Up,
};

const HIDDEN: &str = "<redacted>";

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
                    method: "auth.loginPassword".into(),
                    params: json!({ "password": secret }),
                }
            ),
        ];
        for shown in shown {
            assert!(!shown.contains(secret), "{shown}");
            assert!(shown.contains(HIDDEN), "{shown}");
        }
    }
}
