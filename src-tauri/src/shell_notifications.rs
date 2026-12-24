//! What the desktop app's own system notifications have in common on Linux
//! (`linux_notifications`), macOS (`mac_notifications`) and Windows
//! (`windows_notifications`): what they say, the pictures the page gives for
//! them, and what a click tells the page.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};

use base64::{engine::general_purpose::STANDARD, Engine};
use dirac_host_tauri::{
    notifier::{cut_text, sender_name, Close, Key, Settings, Shown},
    protocol::notifications::Notification,
};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

/// The event that tells the page of a click.
const CLICKED_EVENT: &str = "notification-clicked";

/// What the page is told about a click.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Clicked {
    account: String,
    /// `room`, `invites`, `verification` or `call`.
    opens: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    room_id: Option<String>,
    /// The event the notification was for, while that is known.
    #[serde(skip_serializing_if = "Option::is_none")]
    event_id: Option<String>,
}

impl Clicked {
    pub fn new(key: &Key, said: Option<&Said>) -> Self {
        let (account, opens, room_id) = match key {
            Key::Room { account, room_id } => (account, "room", Some(room_id.clone())),
            Key::Invites { account } => (account, "invites", None),
            Key::SignIn { account } => (account, "verification", None),
            Key::Call { account, .. } => (account, "call", None),
        };
        Clicked {
            account: account.clone(),
            opens,
            event_id: said.and_then(|said| said.event_id.clone()),
            room_id,
        }
    }
}

/// The clicks, on their way to the page. Each is kept until the page says it
/// opened it, for the page that asks next: none may listen yet, as the app
/// was only just started (on macOS by that very click), and one that hears of
/// it may be about to go, since the page is loaded again.
#[derive(Default)]
pub struct Clicks(Mutex<Kept>);

#[derive(Default)]
struct Kept {
    last: u32,
    click: Option<Click>,
}

/// A click with the number the page answers for it by, and knows it again.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Click {
    id: u32,
    #[serde(flatten)]
    clicked: Clicked,
}

impl Clicks {
    /// Tells the page of `clicked`.
    pub fn tell(app: &AppHandle, clicked: Clicked) {
        let click = app.state::<Clicks>().keep(clicked);
        if let Err(error) = app.emit_to("main", CLICKED_EVENT, click) {
            eprintln!("failed to tell the page about a notification click: {error}");
        }
    }

    /// Of two that no page opened, the later one is meant.
    fn keep(&self, clicked: Clicked) -> Click {
        let mut kept = self.0.lock().unwrap();
        kept.last += 1;
        let id = kept.last;
        kept.click.insert(Click { id, clicked }).clone()
    }

    /// The click no page said it opened.
    pub fn waiting(&self) -> Option<Click> {
        self.0.lock().unwrap().click.clone()
    }

    /// The page opened the click `id`: no other page is to.
    pub fn opened(&self, id: u32) {
        self.0.lock().unwrap().click.take_if(|click| click.id == id);
    }
}

/// How much of a message a notification shows at most: more than any of the
/// systems has room for. macOS opens one out to show more of it.
const MAX_CHARS: usize = if cfg!(target_os = "macos") { 600 } else { 300 };

/// The body of a message notification: what the message says, after who sent
/// it where that is not the title already.
fn message_body(notification: &Notification, direct: bool) -> String {
    let text = cut_text(&notification.text, MAX_CHARS);
    if direct {
        text
    } else {
        format!("{}: {text}", sender_name(notification))
    }
}

/// The body while messages are not to show what they say.
fn plain_message_body(notification: &Notification) -> String {
    format!("New inbox notification from {}", sender_name(notification))
}

fn invites_body(count: usize) -> String {
    let requests = if count == 1 { "request" } else { "requests" };
    format!("You have {count} new invitation {requests}.")
}

/// A notification's picture: its pixels row by row, four bytes each.
#[derive(Clone, Debug, PartialEq)]
pub struct Picture {
    pub width: i32,
    pub height: i32,
    pub rgba: Vec<u8>,
}

impl Picture {
    /// The longest side taken; a server shows it far smaller.
    const MAX_SIDE: u32 = 256;

    /// The picture as a PNG file, for a system that takes it from one.
    #[cfg(any(target_os = "macos", windows))]
    pub fn png(&self) -> Result<Vec<u8>, String> {
        let mut file = Vec::new();
        let mut encoder = png::Encoder::new(&mut file, self.width as u32, self.height as u32);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        encoder
            .write_header()
            .and_then(|mut writer| writer.write_image_data(&self.rgba))
            .map_err(|error| error.to_string())?;
        Ok(file)
    }
}

impl TryFrom<crate::desktop::NotificationPicture> for Picture {
    type Error = String;

    fn try_from(sent: crate::desktop::NotificationPicture) -> Result<Self, String> {
        let side = 1..=Self::MAX_SIDE;
        if !side.contains(&sent.width) || !side.contains(&sent.height) {
            return Err("the notification's picture has the wrong size".to_owned());
        }
        let bytes = sent.width as usize * 4 * sent.height as usize;
        let rgba = STANDARD
            .decode(sent.rgba)
            .ok()
            .filter(|rgba| rgba.len() == bytes)
            .ok_or("the notification's picture is cut short")?;
        Ok(Picture {
            width: sent.width as i32,
            height: sent.height as i32,
            rgba,
        })
    }
}

/// What a notification says, also for showing it again when that changes:
/// with a picture that came late, the text of a message that could not be
/// read before, or without what the message says.
#[derive(Clone, Debug, PartialEq)]
pub struct Said {
    /// The event a message's is for.
    pub event_id: Option<String>,
    pub title: String,
    pub body: String,
    /// The body without what the message says, for a message's.
    pub plain: Option<String>,
    pub picture: Option<Arc<Picture>>,
}

impl Said {
    /// The notification for `shown`: what it stands for, and what it says,
    /// with the picture the page gave for it.
    pub fn of(
        shown: &Shown,
        settings: Settings,
        pictures: &Pictures,
    ) -> Result<(Key, Self), String> {
        let key = shown.key().ok_or("nothing to show")?;
        let said = |title: &str, body: String| Said {
            event_id: None,
            title: title.to_owned(),
            body,
            plain: None,
            picture: None,
        };
        let said = match shown {
            Shown::Message {
                room_name,
                direct,
                notification,
                ..
            } => {
                let plain = plain_message_body(notification);
                let body = if settings.content {
                    message_body(notification, *direct)
                } else {
                    plain.clone()
                };
                Said {
                    event_id: Some(notification.event_id.clone()),
                    plain: Some(plain),
                    picture: pictures.of(&notification.event_id),
                    ..said(room_name.as_deref().unwrap_or("Dirac"), body)
                }
            }
            Shown::Invites { new, .. } => said("Invitation", invites_body(new.len())),
            Shown::SignIn { request, .. } => said(request.title(), request.text()),
            Shown::Call { title, .. } => said(title, "Incoming call".to_owned()),
            Shown::Test => return Err("the page tests notifications here".to_owned()),
        };
        Ok((key, said))
    }

    /// What stands for an event, with what can be said of it now
    /// ([`Shown::Message`] with `replaces`); nothing where another event's
    /// stands, it says that already, or what it said was taken out.
    pub fn replaced_by(&self, now: &Said) -> Option<Said> {
        let stands = self.event_id == now.event_id
            && self.body != now.body
            && self.plain.as_ref() != Some(&self.body);
        stands.then(|| Said {
            picture: now.picture.clone().or_else(|| self.picture.clone()),
            ..now.clone()
        })
    }

    /// It without what its message says; nothing where it does not say it.
    pub fn without_text(&self) -> Option<Said> {
        let plain = self.plain.as_ref().filter(|plain| **plain != self.body)?;
        Some(Said {
            body: plain.clone(),
            ..self.clone()
        })
    }

    /// Whether `close` takes away the notification of `key` that says this.
    pub fn goes(&self, close: &Close, key: &Key) -> bool {
        match (close, key) {
            (
                Close::Event {
                    account,
                    room_id,
                    event_id,
                },
                Key::Room {
                    account: a,
                    room_id: r,
                },
            ) => a == account && r == room_id && self.event_id.as_ref() == Some(event_id),
            _ => close.matches(key),
        }
    }
}

/// The pictures the page gave for the events it has shown now.
#[derive(Default)]
pub struct Pictures(Mutex<HashMap<String, Arc<Picture>>>);

impl Pictures {
    /// Lays `picture` by for the notification of `event_id`, until what
    /// this returns is dropped.
    pub fn lay_by(self: &Arc<Self>, event_id: &str, picture: Option<Picture>) -> Option<LaidBy> {
        let event_id = event_id.to_owned();
        self.0
            .lock()
            .unwrap()
            .insert(event_id.clone(), Arc::new(picture?));
        Some(LaidBy {
            pictures: self.clone(),
            event_id,
        })
    }

    fn of(&self, event_id: &str) -> Option<Arc<Picture>> {
        self.0.lock().unwrap().get(event_id).cloned()
    }
}

/// Keeps a picture laid by for an event until its notification was shown,
/// or was refused.
pub struct LaidBy {
    pictures: Arc<Pictures>,
    event_id: String,
}

impl Drop for LaidBy {
    fn drop(&mut self) {
        self.pictures.0.lock().unwrap().remove(&self.event_id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_picture_is_taken_whole_and_of_a_sensible_size_only() {
        let sent = |width, height, bytes: usize| crate::desktop::NotificationPicture {
            width,
            height,
            rgba: STANDARD.encode(vec![7; bytes]),
        };
        let picture = Picture::try_from(sent(2, 3, 24)).unwrap();
        assert_eq!((picture.width, picture.height), (2, 3));
        assert!(Picture::try_from(sent(2, 3, 23)).is_err());
        assert!(Picture::try_from(sent(0, 3, 0)).is_err());
        assert!(Picture::try_from(sent(4096, 4096, 4)).is_err());
        assert!(Picture::try_from(sent(u32::MAX, u32::MAX, 4)).is_err());
    }

    #[test]
    fn a_click_is_kept_until_a_page_says_it_opened_it() {
        let clicked = |room_id: &str| {
            let key = Key::Room {
                account: "@ana:example.org".to_owned(),
                room_id: room_id.to_owned(),
            };
            Clicked::new(&key, None)
        };
        let clicks = Clicks::default();
        let first = clicks.keep(clicked("!a"));
        let second = clicks.keep(clicked("!b"));
        // The page that was told goes: the next one is handed the same.
        assert_eq!(clicks.waiting(), Some(second.clone()));
        assert_eq!(clicks.waiting(), Some(second.clone()));
        // A late word about the one before leaves it.
        clicks.opened(first.id);
        assert_eq!(clicks.waiting(), Some(second.clone()));
        clicks.opened(second.id);
        assert_eq!(clicks.waiting(), None);
        assert!(clicks.keep(clicked("!c")).id > second.id);
        assert_eq!(
            serde_json::to_value(&first).unwrap(),
            serde_json::json!({
                "id": 1, "account": "@ana:example.org", "opens": "room", "roomId": "!a"
            })
        );
    }

    fn told(text: &str, direct: bool) -> Shown {
        Shown::Message {
            account: "@ana:example.org".to_owned(),
            sign_in: None,
            account_name: "Ana".to_owned(),
            account_label: None,
            room_name: Some(if direct { "Bo" } else { "Trail crew" }.to_owned()),
            direct,
            unread: 1,
            notification: Box::new(Notification {
                room_id: "!a:example.org".to_owned(),
                event_id: "$1".to_owned(),
                sender: "@bo:example.org".to_owned(),
                sender_name: Some("Bo".to_owned()),
                event_type: "m.room.message".to_owned(),
                content: serde_json::json!({}),
                sound: true,
                highlight: false,
                matched: None,
                ts: None,
                shield: None,
                seq: None,
                room_name: None,
                text: text.to_owned(),
            }),
            replaces: false,
        }
    }

    fn says(shown: &Shown, content: bool) -> Said {
        let settings = Settings {
            content,
            ..Settings::default()
        };
        Said::of(shown, settings, &Pictures::default()).unwrap().1
    }

    #[test]
    fn a_message_s_says_what_it_says_after_its_sender_in_a_room() {
        let direct = says(&told("Boots on?", true), true);
        assert_eq!((&*direct.title, &*direct.body), ("Bo", "Boots on?"));
        let room = says(&told("Boots on?", false), true);
        assert_eq!((&*room.title, &*room.body), ("Trail crew", "Bo: Boots on?"));
        for direct in [true, false] {
            let off = says(&told("Boots on?", direct), false);
            assert_eq!(off.body, "New inbox notification from Bo");
            assert_eq!(off.without_text(), None);
        }
        assert_eq!(
            room.without_text().unwrap().body,
            "New inbox notification from Bo"
        );
        let mut nameless = told("Boots on?", false);
        let Shown::Message { notification, .. } = &mut nameless else {
            unreachable!()
        };
        notification.sender_name = Some(" ".to_owned());
        assert_eq!(says(&nameless, true).body, "bo: Boots on?");
    }

    #[test]
    fn invitations_are_counted() {
        assert_eq!(invites_body(1), "You have 1 new invitation request.");
        assert_eq!(invites_body(3), "You have 3 new invitation requests.");
    }

    #[test]
    fn a_long_message_is_cut_between_characters() {
        let body = says(&told(&"👋🏽".repeat(MAX_CHARS), true), true).body;
        assert_eq!(body, format!("{}…", "👋🏽".repeat(MAX_CHARS / 2)));
    }

    #[test]
    fn what_stands_for_an_event_takes_its_text_and_keeps_its_picture() {
        let picture = Arc::new(Picture {
            width: 1,
            height: 1,
            rgba: vec![1, 2, 3, 255],
        });
        let sealed = Said {
            picture: Some(picture.clone()),
            ..says(&told("Encrypted message", true), true)
        };
        let now = says(&told("Boots on?", true), true);
        let replaced = sealed.replaced_by(&now).unwrap();
        assert_eq!(replaced.body, "Boots on?");
        assert_eq!(replaced.picture, Some(picture));
        assert_eq!(replaced.replaced_by(&now), None);
        // Taken out while it waited.
        assert_eq!(sealed.without_text().unwrap().replaced_by(&now), None);
        let newer = Said {
            event_id: Some("$2".to_owned()),
            ..sealed
        };
        assert_eq!(newer.replaced_by(&now), None);
    }

    #[test]
    fn a_deleted_message_s_goes_and_another_s_stays() {
        let said = says(&told("Boots on?", true), true);
        let key = told("", true).key().unwrap();
        let deleted = |event_id: &str| Close::Event {
            account: "@ana:example.org".to_owned(),
            room_id: "!a:example.org".to_owned(),
            event_id: event_id.to_owned(),
        };
        assert!(said.goes(&deleted("$1"), &key));
        assert!(!said.goes(&deleted("$2"), &key));
        assert!(said.goes(&Close::All, &key));
    }

    #[test]
    fn a_click_names_the_account_and_what_to_open_there() {
        let account = || "@ana:example.org".to_owned();
        let said = Said {
            event_id: Some("$1".to_owned()),
            title: "Trail crew".to_owned(),
            body: "Bo: Boots on".to_owned(),
            plain: None,
            picture: None,
        };
        let room = Key::Room {
            account: account(),
            room_id: "!a:example.org".to_owned(),
        };
        let clicked = serde_json::to_value(Clicked::new(&room, Some(&said))).unwrap();
        assert_eq!(clicked["account"], "@ana:example.org");
        assert_eq!(clicked["opens"], "room");
        assert_eq!(clicked["roomId"], "!a:example.org");
        assert_eq!(clicked["eventId"], "$1");
        let call = Key::Call {
            account: account(),
            call: "ring".to_owned(),
        };
        let clicked = serde_json::to_value(Clicked::new(&call, None)).unwrap();
        assert_eq!(
            clicked,
            serde_json::json!({ "account": "@ana:example.org", "opens": "call" })
        );
    }

    #[cfg(any(target_os = "macos", windows))]
    #[test]
    fn a_picture_is_written_as_it_is() {
        let picture = Picture {
            width: 2,
            height: 1,
            rgba: vec![235, 190, 18, 255, 1, 2, 3, 255],
        };
        let file = std::io::Cursor::new(picture.png().unwrap());
        let mut reader = png::Decoder::new(file).read_info().unwrap();
        let mut pixels = vec![0; 8];
        reader.next_frame(&mut pixels).unwrap();
        assert_eq!(pixels, picture.rgba);
    }
}
