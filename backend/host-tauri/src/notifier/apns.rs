//! What a push of Apple's says and what follows from it, apart from how iOS
//! hands it over ([`super::ios`]).
//!
//! iOS shows a push before the app hears of it: its title and text are the
//! app's own, chosen by the gateway (`gateway/push.dirac.chat/apns.mjs`), and
//! say nothing of the message. What the notifier would show is there
//! already; what it closes is found by what each delivered notification
//! carries.

use serde::Deserialize;
use serde_json::Value;

use super::Close;

/// The ID the app's pushers name, for the bundle this is; None for a bundle
/// the gateway does not push to (a copy signed under another name).
pub fn app_id(bundle: &str) -> Option<String> {
    matches!(bundle, "chat.dirac" | "chat.dirac.dev").then(|| format!("{bundle}.ios"))
}

/// Whether the app's token is of Apple's sandbox: an app signed for
/// development says so in the profile it carries. One from the App Store or
/// TestFlight carries none, or one for production.
pub fn in_sandbox(profile: &[u8]) -> bool {
    let text = String::from_utf8_lossy(profile);
    text.split_once("<key>aps-environment</key>")
        .is_some_and(|(_, value)| {
            value
                .trim_start()
                .starts_with("<string>development</string>")
        })
}

/// The token as the gateway takes it.
pub fn token_text(token: &[u8]) -> String {
    token.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// What a notification carries: a push, as the gateway wrote it, or one the
/// app itself showed.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(default)]
pub struct Carried {
    /// Names the account of a push.
    pub tag: Option<String>,
    pub room_id: Option<String>,
    pub event_id: Option<String>,
    pub unread: Option<u64>,
    /// The account of the app's own, which is a verification request.
    pub account: Option<String>,
}

impl Carried {
    /// One that is not as the gateway writes it carries nothing.
    pub fn read(json: &[u8]) -> Self {
        let value: Value = serde_json::from_slice(json).unwrap_or_default();
        serde_json::from_value(value).unwrap_or_default()
    }

    pub fn push(&self) -> Option<dirac_core::push::Push> {
        Some(dirac_core::push::Push {
            tag: self.tag.clone()?,
            room_id: self.room_id.clone(),
            event_id: self.event_id.clone(),
            unread: self.unread,
            high_priority: true,
        })
    }
}

/// Whose a delivered notification is.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Whose {
    Account(String),
    /// Of no account here any more.
    Nobody,
    /// It cannot be told now.
    Unknown,
}

/// Whether `close` takes away the delivered notification that carries
/// `carried` and came at `at` (milliseconds since the epoch).
pub fn goes(close: &Close, carried: &Carried, whose: &Whose, at: u64) -> bool {
    if *close == Close::All {
        return true;
    }
    let account = match whose {
        Whose::Account(account) => account,
        // A test's says of whom it is as little, and goes by itself.
        Whose::Nobody => return carried.tag.is_some(),
        Whose::Unknown => return false,
    };
    let sign_in = carried.account.is_some();
    let room = carried.room_id.as_ref();
    match close {
        Close::All => true,
        Close::Rooms {
            account: a,
            room_ids,
        } => a == account && room.is_some_and(|room| room_ids.contains(room)),
        Close::SignIn { account: a } => a == account && sign_in,
        Close::Read { account: a } => a == account && !sign_in,
        Close::Account { account: a } => a == account,
        Close::Event {
            account: a,
            room_id,
            event_id,
        } => a == account && room == Some(room_id) && carried.event_id.as_ref() == Some(event_id),
        Close::Except { accounts } => !accounts.contains(account),
        Close::LeftOver {
            account: a,
            unread,
            before,
        } => a == account && at < *before && room.is_some_and(|room| !unread.contains(room)),
        // A push does not say that it is an invitation: its room names it
        // (`Output::shows_pushes`). Calls have no notification of their own.
        Close::Invites { .. } | Close::Call { .. } => false,
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    const ANA: &str = "@ana:example.org";
    const BO: &str = "@bo:example.org";

    fn carried(value: Value) -> Carried {
        Carried::read(value.to_string().as_bytes())
    }

    fn message() -> Carried {
        carried(json!({
            "aps": {"alert": {"loc-key": "New message or invitation"}, "content-available": 1},
            "v": 1, "tag": "tag-1", "room_id": "!a:example.org", "event_id": "$1", "unread": 2,
        }))
    }

    #[test]
    fn a_push_reads_as_the_gateway_writes_it() {
        let push = message().push().unwrap();
        assert_eq!(push.tag, "tag-1");
        assert_eq!(push.room_id.as_deref(), Some("!a:example.org"));
        assert_eq!(push.event_id.as_deref(), Some("$1"));
        assert_eq!(push.unread, Some(2));
        let wake = carried(json!({"aps": {}, "v": 1, "tag": "tag-1", "wake": "verification"}));
        let push = wake.push().unwrap();
        assert_eq!((push.event_id, push.unread), (None, None));
        for odd in [json!({"tag": 3}), json!([]), json!({"aps": {"alert": "x"}})] {
            assert_eq!(carried(odd).push(), None);
        }
        assert_eq!(Carried::read(b"no JSON"), Carried::default());
    }

    #[test]
    fn only_the_app_s_own_bundles_have_a_push_service() {
        assert_eq!(app_id("chat.dirac").as_deref(), Some("chat.dirac.ios"));
        assert_eq!(
            app_id("chat.dirac.dev").as_deref(),
            Some("chat.dirac.dev.ios")
        );
        assert_eq!(app_id("org.example.dirac"), None);
        assert_eq!(token_text(&[0, 0xab, 0x0f]), "00ab0f");
    }

    #[test]
    fn a_profile_for_development_means_the_sandbox() {
        let profile = |value: &str| {
            let mut bytes = vec![0x30, 0x82, 0xff];
            bytes.extend(
                format!("<key>aps-environment</key>\n\t\t<string>{value}</string>").bytes(),
            );
            bytes
        };
        assert!(in_sandbox(&profile("development")));
        assert!(!in_sandbox(&profile("production")));
        assert!(!in_sandbox(b"<key>get-task-allow</key><true/>"));
    }

    #[test]
    fn a_close_finds_what_it_takes_away() {
        let ana = Whose::Account(ANA.to_owned());
        let hit = |close: &Close| goes(close, &message(), &ana, 100);
        let account = || ANA.to_owned();
        let rooms = |id: &str| Close::Rooms {
            account: account(),
            room_ids: vec![id.to_owned()],
        };
        let event = |id: &str| Close::Event {
            account: account(),
            room_id: "!a:example.org".to_owned(),
            event_id: id.to_owned(),
        };
        let left_over = |unread: &[&str], before| Close::LeftOver {
            account: account(),
            unread: unread.iter().map(|id| (*id).to_owned()).collect(),
            before,
        };
        assert!(hit(&Close::All));
        assert!(hit(&rooms("!a:example.org")));
        assert!(!hit(&rooms("!b:example.org")));
        assert!(hit(&event("$1")));
        assert!(!hit(&event("$2")));
        assert!(hit(&Close::Read { account: account() }));
        assert!(!hit(&Close::SignIn { account: account() }));
        assert!(hit(&Close::Account { account: account() }));
        assert!(!hit(&Close::Account {
            account: BO.to_owned()
        }));
        assert!(!hit(&Close::Except {
            accounts: vec![account()]
        }));
        assert!(hit(&Close::Except {
            accounts: vec![BO.to_owned()]
        }));
        assert!(hit(&left_over(&[], 101)));
        assert!(!hit(&left_over(&[], 100)), "it came in this run");
        assert!(!hit(&left_over(&["!a:example.org"], 101)));
    }

    #[test]
    fn a_verification_request_goes_only_when_it_is_over() {
        let request = Carried {
            account: Some(ANA.to_owned()),
            ..Carried::default()
        };
        let ana = Whose::Account(ANA.to_owned());
        let account = || ANA.to_owned();
        assert!(goes(
            &Close::SignIn { account: account() },
            &request,
            &ana,
            0
        ));
        assert!(!goes(
            &Close::Read { account: account() },
            &request,
            &ana,
            0
        ));
        assert!(goes(
            &Close::Account { account: account() },
            &request,
            &ana,
            0
        ));
    }

    #[test]
    fn what_a_signed_out_account_left_goes_with_the_next_close() {
        let close = Close::Read {
            account: BO.to_owned(),
        };
        assert!(goes(&close, &message(), &Whose::Nobody, 0));
        assert!(!goes(&close, &message(), &Whose::Unknown, 0));
        assert!(
            !goes(&close, &Carried::default(), &Whose::Nobody, 0),
            "a test's"
        );
    }
}
