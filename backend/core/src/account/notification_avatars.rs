//! Notification artwork, fetched as the account that received the message.

use matrix_sdk::{
    media::{
        MediaFormat, MediaRequestParameters, MediaThumbnailSettings,
        store::IgnoreMediaRetentionPolicy,
    },
    ruma::{OwnedMxcUri, RoomId, UserId, events::room::MediaSource, media::Method},
};
use serde_json::Value;
use sha2::{Digest, Sha256};

use super::{
    AccountBackend, Active,
    download::{Session, Within},
};

const MAX_BYTES: u64 = 256 * 1024;
const SIZE: u32 = 96;

impl AccountBackend {
    /// Hands `found` the picture kept from an earlier notification at once,
    /// if there is one, then the current one when it is another.
    pub(crate) async fn notification_avatar(
        &self,
        sign_in: &str,
        room: &str,
        sender: Option<&str>,
        http: &reqwest::Client,
        mut found: impl FnMut(Vec<u8>),
    ) {
        let Ok(room) = RoomId::parse(room) else {
            return;
        };
        let Ok(sender) = sender.map(UserId::parse).transpose() else {
            return;
        };
        let Ok(active) = self.inner.bound(&self.inner.bind(Some(sign_in))).await else {
            return;
        };
        if self.inner.closing() {
            return;
        }
        let session = Session::new(self.inner.phase.subscribe(), &active);
        let (kind, key) = match &sender {
            Some(sender) => ("m.room.member", sender.as_str()),
            None => ("m.room.avatar", ""),
        };
        let pictures = async {
            let kept = active.kept_thumbnail(&room, sender.as_deref()).await;
            if let Some(kept) = &kept {
                found(kept.clone());
            }
            let current = active.state_thumbnail(http, &room, kind, key).await;
            if let Some(current) = current
                && kept.as_ref() != Some(&current)
            {
                found(current);
            }
        };
        tokio::select! {
            biased;
            _ = session.ended() => {}
            _ = pictures => {}
        }
    }
}

impl Active {
    /// The thumbnail kept for the picture the store knows, without asking
    /// the homeserver anything.
    async fn kept_thumbnail(&self, room: &RoomId, sender: Option<&UserId>) -> Option<Vec<u8>> {
        let room = self.client.get_room(room)?;
        let uri = match sender {
            Some(sender) => room
                .get_member_no_sync(sender)
                .await
                .ok()??
                .avatar_url()?
                .to_owned(),
            None => room.avatar_url()?,
        };
        let request = cache_request(&MediaSource::Plain(uri), &thumbnail_settings())?;
        self.client
            .media()
            .get_cached_media_content(&request)
            .await
            .ok()?
    }

    async fn state_thumbnail(
        &self,
        http: &reqwest::Client,
        room: &RoomId,
        kind: &str,
        key: &str,
    ) -> Option<Vec<u8>> {
        // The small push sync can see the message before the main store has
        // the latest membership or room avatar. Read its current state.
        let mut url = self.client.homeserver();
        url.path_segments_mut().ok()?.pop_if_empty().extend([
            "_matrix",
            "client",
            "v3",
            "rooms",
            room.as_str(),
            "state",
            kind,
            key,
        ]);
        let token = self.client.access_token()?;
        let ask = |token: &str| crate::util::send_logged(http.get(url.clone()).bearer_auth(token));
        let mut response = ask(&token).await.ok()?;
        if response.status() == reqwest::StatusCode::UNAUTHORIZED
            && super::auth::renew_token(&self.client, &token).await
        {
            response = ask(&self.client.access_token()?).await.ok()?;
        }
        if !response.status().is_success() {
            return None;
        }
        // A state event is small, including when it gives encryption keys.
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.ok()? {
            if bytes.len() + chunk.len() > MAX_BYTES as usize {
                return None;
            }
            bytes.extend_from_slice(&chunk);
        }
        let content: Value = crate::util::from_json_slice(&bytes).ok()?;
        let source = avatar_source(&content, kind == "m.room.member")?;
        let settings = thumbnail_settings();
        // Use the sign-in's existing bounded media store. Give notification
        // entries their own keys, including all key/hash data for encrypted
        // files, so an address alone cannot select previously decrypted data.
        let request = cache_request(&source, &settings)?;
        if let Ok(Some(bytes)) = self.client.media().get_cached_media_content(&request).await {
            return Some(bytes);
        }
        let Within::Body(bytes) = self
            .notification_thumbnail(http, &source, &settings, MAX_BYTES)
            .await
            .ok()?
        else {
            return None;
        };
        if let Ok(cache) = self.client.media_store().lock().await {
            let _ = cache
                .add_media_content(&request, bytes.clone(), IgnoreMediaRetentionPolicy::No)
                .await;
        }
        Some(bytes)
    }
}

fn thumbnail_settings() -> MediaThumbnailSettings {
    MediaThumbnailSettings::with_method(Method::Crop, SIZE.into(), SIZE.into())
}

fn avatar_source(content: &Value, member: bool) -> Option<MediaSource> {
    let encrypted = (!member)
        .then(|| {
            content
                .pointer("/info/thumbnail_file")
                .or_else(|| content.get("file"))
        })
        .flatten()
        .filter(|value| !value.is_null());
    let source = if let Some(file) = encrypted {
        MediaSource::Encrypted(serde_json::from_value(file.clone()).ok()?)
    } else {
        let field = if member { "avatar_url" } else { "url" };
        MediaSource::Plain(content.get(field)?.as_str()?.into())
    };
    let uri = match &source {
        MediaSource::Plain(uri) => uri,
        MediaSource::Encrypted(file) => &file.url,
    };
    uri.parts().ok()?;
    Some(source)
}

fn cache_request(
    source: &MediaSource,
    settings: &MediaThumbnailSettings,
) -> Option<MediaRequestParameters> {
    let descriptor = match source {
        MediaSource::Plain(uri) => serde_json::to_vec(uri),
        MediaSource::Encrypted(file) => serde_json::to_vec(file),
    }
    .ok()?;
    let digest: String = Sha256::digest(descriptor)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    let uri = OwnedMxcUri::from(format!("mxc://notification-avatar.invalid/{digest}"));
    Some(MediaRequestParameters {
        source: MediaSource::Plain(uri),
        format: MediaFormat::Thumbnail(settings.clone()),
    })
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::account::auth::tests::signed_in;

    #[test]
    fn avatar_addresses_are_matrix_media_and_encrypted_thumbnails_take_precedence() {
        assert!(avatar_source(&json!({"avatar_url": "https://example.org/a"}), true).is_none());
        assert!(avatar_source(&json!({"membership": "join"}), true).is_none());
        assert!(
            avatar_source(
                &json!({
                    "url": "mxc://example.org/plain",
                    "info": {"thumbnail_file": {"url": "mxc://example.org/incomplete"}}
                }),
                false
            )
            .is_none()
        );
        let member =
            avatar_source(&json!({"avatar_url": "mxc://example.org/photo"}), true).unwrap();
        let room = avatar_source(&json!({"url": "mxc://example.org/photo"}), false).unwrap();
        let settings = thumbnail_settings();
        let cached = |source| cache_request(source, &settings).unwrap().uri().to_owned();
        assert_eq!(cached(&member), cached(&room));
        let changed = avatar_source(&json!({"avatar_url": "mxc://example.org/new"}), true).unwrap();
        assert_ne!(cached(&member), cached(&changed));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_sign_in_reuses_a_thumbnail_but_another_sign_in_fetches_its_own() {
        let request = |body: &'static str| {
            signed_in(move |received| {
                if received.path.contains("/state/m.room.member/") {
                    return Some((200, json!({"avatar_url": "mxc://example.org/current"})));
                }
                received
                    .path
                    .contains("/client/v1/media/thumbnail/")
                    .then(|| (200, json!(body)))
            })
        };
        let http = crate::transport::notification_media_client(None).unwrap();
        let fetch = |account: AccountBackend, sign_in: String| {
            let http = http.clone();
            async move {
                let mut found = Vec::new();
                account
                    .notification_avatar(
                        &sign_in,
                        "!room:example.org",
                        Some("@sender:example.org"),
                        &http,
                        |picture| found.push(picture),
                    )
                    .await;
                assert!(found.len() <= 1, "one picture is handed out once");
                found.pop()
            }
        };
        let (first, session, _, log) = request("first").await;
        assert_eq!(fetch(first.clone(), "old-sign-in".into()).await, None);
        for _ in 0..2 {
            assert_eq!(
                fetch(first.clone(), session.sign_in.clone())
                    .await
                    .as_deref(),
                Some(b"\"first\"".as_slice()),
            );
        }
        {
            let requests = log.lock().unwrap();
            assert_eq!(
                requests
                    .iter()
                    .filter(|url| url.contains("/state/m.room.member/"))
                    .count(),
                2
            );
            assert_eq!(
                requests
                    .iter()
                    .filter(|url| url.contains("/media/thumbnail/"))
                    .count(),
                1
            );
        }

        let (second, session, _, _) = request("second").await;
        assert_eq!(
            fetch(second, session.sign_in.clone()).await.as_deref(),
            Some(b"\"second\"".as_slice()),
        );
    }

    /// The picture of the last notification comes at once from the device,
    /// also when the homeserver says nothing of it this time.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_picture_kept_from_before_needs_no_homeserver() {
        let down = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let answers = down.clone();
        let (account, active, _, log) = signed_in(move |received| {
            if received.path.contains("/sync") {
                return Some((
                    200,
                    json!({"next_batch": "one", "rooms": {"join": {"!room:example.org": {"state": {"events": [{
                        "type": "m.room.member",
                        "state_key": "@sender:example.org",
                        "sender": "@sender:example.org",
                        "event_id": "$member",
                        "origin_server_ts": 1,
                        "content": {"membership": "join", "avatar_url": "mxc://example.org/current"},
                    }]}}}}}),
                ));
            }
            if answers.load(std::sync::atomic::Ordering::SeqCst) {
                return None;
            }
            if received.path.contains("/state/m.room.member/") {
                return Some((200, json!({"avatar_url": "mxc://example.org/current"})));
            }
            received
                .path
                .contains("/client/v1/media/thumbnail/")
                .then(|| (200, json!("picture")))
        })
        .await;
        active
            .client
            .sync_once(matrix_sdk::config::SyncSettings::default())
            .await
            .unwrap();
        let http = crate::transport::notification_media_client(None).unwrap();
        let fetch = async || {
            let mut found = Vec::new();
            account
                .notification_avatar(
                    &active.sign_in,
                    "!room:example.org",
                    Some("@sender:example.org"),
                    &http,
                    |picture| found.push(picture),
                )
                .await;
            found
        };
        let picture = vec![b"\"picture\"".to_vec()];
        assert_eq!(fetch().await, picture);
        // The same picture again is not handed out twice.
        assert_eq!(fetch().await, picture);
        down.store(true, std::sync::atomic::Ordering::SeqCst);
        assert_eq!(fetch().await, picture);
        let thumbnails = log
            .lock()
            .unwrap()
            .iter()
            .filter(|url| url.contains("/media/thumbnail/"))
            .count();
        assert_eq!(thumbnails, 1);
    }
}
