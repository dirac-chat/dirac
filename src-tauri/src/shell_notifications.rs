//! What the desktop app's own system notifications have in common on Linux
//! (`linux_notifications`) and macOS (`mac_notifications`): what they say,
//! the pictures the page gives for them, and what a click tells the page.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};

use base64::{engine::general_purpose::STANDARD, Engine};
use dirac_host_tauri::{notifier::Key, protocol::notifications::Notification};
use serde::Serialize;

/// The event that tells the page of a click.
pub const CLICKED_EVENT: &str = "notification-clicked";

/// What the page is told about a click.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Clicked {
    account: String,
    /// `notifications`, `invites` or `verification`.
    opens: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    room_id: Option<String>,
}

impl From<&Key> for Clicked {
    fn from(key: &Key) -> Self {
        match key {
            Key::Room { account, room_id } => Clicked {
                account: account.clone(),
                opens: "notifications",
                room_id: Some(room_id.clone()),
            },
            Key::Invites { account } => Clicked {
                account: account.clone(),
                opens: "invites",
                room_id: None,
            },
            Key::SignIn { account } => Clicked {
                account: account.clone(),
                opens: "verification",
                room_id: None,
            },
        }
    }
}

/// The body of a message notification: who sent it, never what it says.
pub fn message_body(notification: &Notification) -> String {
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

pub fn invites_body(count: usize) -> String {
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

/// What a room's notification says, for showing it again with a picture
/// that came late.
#[derive(Clone)]
pub struct Said {
    pub event_id: String,
    pub title: String,
    pub body: String,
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
}
