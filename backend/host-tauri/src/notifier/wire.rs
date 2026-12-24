//! What the Android output hands the Kotlin helper (`DiracNotifications`):
//! one JSON object per call, so that the JNI surface stays two strings.

use serde_json::{Value, json};

use super::{Close, Forget, Settings, Shown, SignInRequest, cut_text, sender_name};

// The helper's channels (`DiracNotifications.CHANNEL_*`).
pub const CHANNEL_DIRECT: &str = "messages_direct";
pub const CHANNEL_MENTIONS: &str = "messages_mentions";
pub const CHANNEL_ROOMS: &str = "messages_rooms";
pub const CHANNEL_SILENT: &str = "messages_silent";
pub const CHANNEL_INVITATIONS: &str = "invitations";
pub const CHANNEL_SIGN_INS: &str = "sign_ins";

/// The channel a notification goes to: its sound and how it interrupts are
/// the channel's, which the user tunes in the system's settings.
pub fn channel(shown: &Shown, settings: Settings) -> &'static str {
    match shown {
        Shown::Message {
            notification,
            direct,
            ..
        } => {
            if !settings.sound || !notification.sound {
                CHANNEL_SILENT
            } else if notification.matched.is_some() {
                // Named or a keyword: `highlight` alone also covers every
                // message of a room set to notify with a sound.
                CHANNEL_MENTIONS
            } else if *direct {
                CHANNEL_DIRECT
            } else {
                CHANNEL_ROOMS
            }
        }
        Shown::Invites { .. } if settings.sound => CHANNEL_INVITATIONS,
        Shown::Invites { .. } => CHANNEL_SILENT,
        Shown::SignIn { .. } if settings.sound => CHANNEL_SIGN_INS,
        Shown::SignIn { .. } | Shown::Call { .. } => CHANNEL_SILENT,
        Shown::Test if settings.sound => CHANNEL_DIRECT,
        Shown::Test => CHANNEL_SILENT,
    }
}

/// How much of a name goes to the system, which keeps it with every message
/// a notification shows and takes no notification beyond a size. Longer than
/// any of its layouts has room for.
const NAME_CHARS: usize = 200;

fn name(text: &str) -> String {
    cut_text(text, NAME_CHARS)
}

/// The request for `DiracNotifications.post`.
pub fn post(shown: &Shown, settings: Settings) -> Value {
    let channel = channel(shown, settings);
    match shown {
        Shown::Message {
            account,
            sign_in: _,
            account_name,
            account_label,
            room_name,
            direct,
            unread,
            notification,
            replaces,
        } => {
            let sender_name = name(&sender_name(notification));
            // A message whose sender the timeline would warn about says
            // nothing of itself (the backend withheld it).
            let text = if settings.content && notification.shield.is_none() {
                notification.text.clone()
            } else {
                "New message".to_owned()
            };
            json!({
                "kind": "message",
                "account": account,
                "accountName": name(account_name),
                "accountLabel": account_label.as_deref().map(name),
                "roomId": notification.room_id,
                "roomName": room_name.as_deref().map(name),
                "direct": direct,
                "eventId": notification.event_id,
                "ts": notification.ts,
                "sender": notification.sender,
                "senderName": sender_name,
                "text": text,
                // Whether what messages say shows: when not, the messages
                // shown before say nothing either.
                "content": settings.content,
                "unread": unread,
                "channel": channel,
                "replaces": replaces,
            })
        }
        Shown::Invites {
            account,
            account_name,
            account_label,
            new,
        } => json!({
            "kind": "invites",
            "account": account,
            "accountName": name(account_name),
            "accountLabel": account_label.as_deref().map(name),
            "rooms": new.iter().map(|room| name(room)).collect::<Vec<_>>(),
            "channel": channel,
        }),
        Shown::SignIn {
            account,
            account_label,
            request,
        } => {
            let mut json = json!({
                "kind": "signIn",
                "account": account,
                "accountLabel": account_label.as_deref().map(name),
                "title": request.title(),
                "text": SignInRequest {
                    device_name: request.device_name.as_deref().map(name),
                    ..request.clone()
                }
                .text(),
                "channel": channel,
            });
            if let Some(at) = request.expires_at {
                json["expiresAt"] = json!(at);
            }
            json
        }
        // Only the desktop app shows these.
        Shown::Call { title, .. } => json!({ "kind": "call", "title": title, "channel": channel }),
        Shown::Test => json!({ "kind": "test", "channel": channel }),
    }
}

/// The request for `DiracNotifications.cancel`.
pub fn cancel(close: &Close) -> Value {
    match close {
        Close::Rooms { account, room_ids } => json!({ "account": account, "roomIds": room_ids }),
        Close::Invites { account } => json!({ "account": account, "invites": true }),
        Close::SignIn { account } => json!({ "account": account, "signIn": true }),
        Close::Call { account, call } => json!({ "account": account, "call": call }),
        Close::Read { account } => json!({ "account": account, "read": true }),
        Close::Account { account } => json!({ "account": account }),
        Close::Event {
            account,
            room_id,
            event_id,
        } => json!({ "account": account, "roomId": room_id, "eventId": event_id }),
        Close::All => json!({}),
        Close::Except { accounts } => {
            let mut except: Vec<&String> = accounts.iter().collect();
            except.sort();
            json!({ "except": except })
        }
        Close::LeftOver {
            account,
            unread,
            before,
        } => {
            let mut keep: Vec<&String> = unread.iter().collect();
            keep.sort();
            json!({ "account": account, "keep": keep, "before": before })
        }
    }
}

/// The request for `DiracNotifications.forget`.
pub fn forget(forget: &Forget) -> Value {
    match forget {
        Forget::Account { account } => json!({ "account": account }),
        Forget::Rooms { account, room_ids } => json!({ "account": account, "roomIds": room_ids }),
        Forget::Except { account, joined } => json!({ "account": account, "joined": joined }),
    }
}

#[cfg(test)]
mod tests {
    use dirac_protocol::notifications::{MatchKind, Matched, Notification};

    use super::*;

    fn message(sound: bool, named: bool, direct: bool) -> Shown {
        Shown::Message {
            account: "@ana:example.org".into(),
            sign_in: None,
            account_name: "Ana Lima".into(),
            account_label: None,
            room_name: Some("Weekend hike".into()),
            direct,
            unread: 2,
            notification: Box::new(Notification {
                room_id: "!hike:example.org".into(),
                event_id: "$e1".into(),
                sender: "@bo:example.org".into(),
                sender_name: None,
                event_type: "m.room.message".into(),
                content: json!({"msgtype": "m.text", "body": "Trailhead at 8?"}),
                sound,
                highlight: named || direct,
                matched: named.then(|| Matched {
                    kinds: vec![MatchKind::UserMention],
                    keywords: Vec::new(),
                }),
                ts: Some(1_700_000_000_000),
                shield: None,
                seq: None,
                room_name: None,
                text: "Trailhead at 8?".into(),
            }),
            replaces: false,
        }
    }

    #[test]
    fn the_channel_follows_the_rules_and_the_sound_switch() {
        let on = Settings::default();
        let quiet = Settings { sound: false, ..on };
        assert_eq!(channel(&message(true, false, true), on), CHANNEL_DIRECT);
        assert_eq!(channel(&message(true, true, true), on), CHANNEL_MENTIONS);
        assert_eq!(channel(&message(true, true, false), on), CHANNEL_MENTIONS);
        assert_eq!(channel(&message(true, false, false), on), CHANNEL_ROOMS);
        // A room set to notify every message with a sound pings without
        // naming anyone: it is a room's message, not a mention.
        let Shown::Message {
            mut notification, ..
        } = message(true, false, false)
        else {
            unreachable!()
        };
        notification.highlight = true;
        let loud_room = Shown::Message {
            account: "@ana:example.org".into(),
            sign_in: None,
            account_name: "Ana".into(),
            account_label: None,
            room_name: None,
            direct: false,
            unread: 1,
            notification,
            replaces: false,
        };
        assert_eq!(channel(&loud_room, on), CHANNEL_ROOMS);
        // Notify Silent.
        assert_eq!(channel(&message(false, true, true), on), CHANNEL_SILENT);
        // The device's sound switch off silences every one.
        assert_eq!(channel(&message(true, true, true), quiet), CHANNEL_SILENT);
        let invites = Shown::Invites {
            account: "@ana:example.org".into(),
            account_name: "Ana".into(),
            account_label: None,
            new: vec!["Book club".into()],
        };
        assert_eq!(channel(&invites, on), CHANNEL_INVITATIONS);
        assert_eq!(channel(&invites, quiet), CHANNEL_SILENT);
    }

    #[test]
    fn a_message_shows_its_text_only_when_the_user_lets_it() {
        let shown = message(true, false, false);
        let with = post(&shown, Settings::default());
        assert_eq!(with["text"], "Trailhead at 8?");
        assert_eq!(with["senderName"], "bo");
        assert_eq!(with["roomName"], "Weekend hike");
        assert_eq!(with["eventId"], "$e1");
        // When it was sent, which can be long before it is shown.
        assert_eq!(with["ts"], 1_700_000_000_000_u64);
        assert_eq!(with["unread"], 2);
        let without = post(
            &shown,
            Settings {
                content: false,
                ..Settings::default()
            },
        );
        assert_eq!(without["text"], "New message");
        // Messages shown before lose their text too.
        assert_eq!(with["content"], true);
        assert_eq!(without["content"], false);
        assert!(!without.to_string().contains("Trailhead"));
        // A sender the timeline would warn about: nothing of the message.
        let Shown::Message {
            mut notification, ..
        } = shown.clone()
        else {
            unreachable!()
        };
        notification.shield = Some(dirac_protocol::timeline::Shield::Unverified);
        notification.content = json!({});
        let warned = Shown::Message {
            account: "@ana:example.org".into(),
            sign_in: None,
            account_name: "Ana Lima".into(),
            account_label: None,
            room_name: None,
            direct: false,
            unread: 1,
            notification,
            replaces: false,
        };
        assert_eq!(post(&warned, Settings::default())["text"], "New message");
    }

    /// The system keeps a name with each message a notification shows, and
    /// takes about 1 MB in all.
    #[test]
    fn a_name_of_any_length_leaves_a_request_the_system_takes() {
        let long = "🌲".repeat(16_000);
        let Shown::Message {
            mut notification, ..
        } = message(true, false, false)
        else {
            unreachable!()
        };
        notification.sender_name = Some(long.clone());
        let shown = Shown::Message {
            account: "@ana:example.org".into(),
            sign_in: None,
            account_name: long.clone(),
            account_label: Some(long.clone()),
            room_name: Some(long.clone()),
            direct: false,
            unread: 1,
            notification,
            replaces: false,
        };
        let request = post(&shown, Settings::default());
        for name in ["senderName", "accountName", "accountLabel", "roomName"] {
            let name = request[name].as_str().unwrap();
            assert_eq!(name.chars().count(), 201);
            assert!(name.starts_with("🌲🌲") && name.ends_with('…'));
        }
        assert_eq!(request["text"], "Trailhead at 8?");
        let invites = Shown::Invites {
            account: "@ana:example.org".into(),
            account_name: long.clone(),
            account_label: None,
            new: vec![long.clone(), "Book club".into()],
        };
        let sign_in = Shown::SignIn {
            account: "@ana:example.org".into(),
            account_label: Some(long.clone()),
            request: SignInRequest {
                flow_id: "flow".into(),
                device_name: Some(long),
                verifies: true,
                expires_at: None,
            },
        };
        let on = Settings::default();
        assert_eq!(post(&invites, on)["rooms"][1], "Book club");
        assert!(
            post(&sign_in, on)["text"]
                .as_str()
                .unwrap()
                .ends_with("… signed in to your account. If it is you, verify it.")
        );
        for request in [request, post(&invites, on), post(&sign_in, on)] {
            assert!(request.to_string().len() < 5_000);
        }
        // An ordinary one is as it was.
        assert_eq!(
            post(&message(true, false, false), on)["roomName"],
            "Weekend hike"
        );
    }

    #[test]
    fn a_sign_in_s_request_has_its_own_channel_and_says_when_it_goes() {
        let shown = Shown::SignIn {
            account: "@ana:example.org".into(),
            account_label: None,
            request: super::super::SignInRequest {
                flow_id: "flow".into(),
                device_name: Some("Dirac Web".into()),
                verifies: true,
                expires_at: Some(1_700),
            },
        };
        let on = Settings::default();
        let request = post(&shown, on);
        assert_eq!(request["kind"], "signIn");
        assert_eq!(request["channel"], CHANNEL_SIGN_INS);
        assert_eq!(request["expiresAt"], 1_700);
        assert!(request["text"].as_str().unwrap().starts_with("Dirac Web"));
        let quiet = Settings { sound: false, ..on };
        assert_eq!(channel(&shown, quiet), CHANNEL_SILENT);
        let account = || "@ana:example.org".to_owned();
        assert_eq!(
            cancel(&Close::SignIn { account: account() }),
            json!({"account": account(), "signIn": true})
        );
        assert_eq!(
            cancel(&Close::Read { account: account() }),
            json!({"account": account(), "read": true})
        );
    }

    #[test]
    fn closing_what_an_earlier_run_left_keeps_unread_rooms_and_this_runs() {
        let request = cancel(&Close::LeftOver {
            account: "@ana:example.org".into(),
            unread: vec!["!b".into(), "!a".into()],
            before: 1_700,
        });
        assert_eq!(request["keep"], json!(["!a", "!b"]));
        // Only what was posted before this run began.
        assert_eq!(request["before"], 1_700);
        assert_eq!(cancel(&Close::All), json!({}));
        assert_eq!(
            cancel(&Close::Except {
                accounts: vec!["@bo:example.org".into(), "@ana:example.org".into()]
            }),
            json!({"except": ["@ana:example.org", "@bo:example.org"]})
        );
        assert_eq!(
            cancel(&Close::Event {
                account: "@ana:example.org".into(),
                room_id: "!a".into(),
                event_id: "$e".into(),
            }),
            json!({"account": "@ana:example.org", "roomId": "!a", "eventId": "$e"})
        );
        assert_eq!(
            cancel(&Close::Invites {
                account: "@ana:example.org".into()
            }),
            json!({"account": "@ana:example.org", "invites": true})
        );
    }
}
