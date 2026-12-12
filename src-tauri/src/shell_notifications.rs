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
    notifier::{Key, Shown},
    protocol::notifications::Notification,
};
use serde::Serialize;

/// The event that tells the page of a click.
pub const CLICKED_EVENT: &str = "notification-clicked";

/// What the page is told about a click.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Clicked {
    account: String,
    /// `room`, `notifications`, `invites`, `verification` or `call`.
    opens: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    room_id: Option<String>,
    /// The event the notification was for, while that is known.
    #[serde(skip_serializing_if = "Option::is_none")]
    event_id: Option<String>,
}

impl Clicked {
    pub fn new(key: &Key, said: Option<&Said>) -> Self {
        // On Linux and macOS a message opens the list of notifications.
        let message = if cfg!(windows) {
            "room"
        } else {
            "notifications"
        };
        let (account, opens, room_id) = match key {
            Key::Room { account, room_id } => (account, message, Some(room_id.clone())),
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

/// The body of a message notification: who sent it, never what it says.
fn message_body(notification: &Notification) -> String {
    let name = notification
        .sender_name
        .as_deref()
        .filter(|name| !name.trim().is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| {
            notification
                .sender
                .trim_start_matches('@')
                .split(':')
                .next()
                .unwrap_or_default()
                .to_owned()
        });
    format!("New inbox notification from {name}")
}

fn invites_body(count: usize) -> String {
    format!("You have {count} new invitation request.")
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

/// What a notification says, also for showing it again with a picture that
/// came late.
#[derive(Clone, Debug)]
pub struct Said {
    /// The event a message's is for.
    pub event_id: Option<String>,
    pub title: String,
    pub body: String,
}

impl Said {
    /// The notification for `shown`: what it stands for, and what it says.
    pub fn of(shown: &Shown) -> Result<(Key, Self), String> {
        let key = shown.key();
        let (event_id, title, body) = match shown {
            Shown::Message {
                room_name,
                notification,
                ..
            } => (
                Some(notification.event_id.clone()),
                room_name.clone().unwrap_or_else(|| "Dirac".to_owned()),
                message_body(notification),
            ),
            Shown::Invites { new, .. } => (None, "Invitation".to_owned(), invites_body(new.len())),
            Shown::SignIn { request, .. } => (None, request.title().to_owned(), request.text()),
            Shown::Call { title, .. } => (None, title.clone(), "Incoming call".to_owned()),
            Shown::Test => return Err("the page tests notifications here".to_owned()),
        };
        let said = Said {
            event_id,
            title,
            body,
        };
        Ok((key.ok_or("nothing to show")?, said))
    }
}

/// The pictures the page gave for the events it has shown now.
#[derive(Default)]
pub struct Pictures(Mutex<HashMap<String, Picture>>);

impl Pictures {
    /// Lays `picture` by for the notification of `event_id`, until what
    /// this returns is dropped.
    pub fn lay_by(self: &Arc<Self>, event_id: &str, picture: Option<Picture>) -> Option<LaidBy> {
        let event_id = event_id.to_owned();
        self.0.lock().unwrap().insert(event_id.clone(), picture?);
        Some(LaidBy {
            pictures: self.clone(),
            event_id,
        })
    }

    pub fn of(&self, event_id: &str) -> Option<Picture> {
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
    fn a_click_names_the_account_and_what_to_open_there() {
        let account = || "@ana:example.org".to_owned();
        let said = Said {
            event_id: Some("$1".to_owned()),
            title: "Trail crew".to_owned(),
            body: "New inbox notification from Bo".to_owned(),
        };
        let room = Key::Room {
            account: account(),
            room_id: "!a:example.org".to_owned(),
        };
        let clicked = serde_json::to_value(Clicked::new(&room, Some(&said))).unwrap();
        assert_eq!(clicked["account"], "@ana:example.org");
        let opens = if cfg!(windows) {
            "room"
        } else {
            "notifications"
        };
        assert_eq!(clicked["opens"], opens);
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
