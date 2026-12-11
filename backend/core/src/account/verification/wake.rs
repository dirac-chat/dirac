//! Waking the account's phones for a verification request.
//!
//! A request goes from device to device, and a homeserver sends no push for
//! that: a phone whose app is in the background or closed would only find it
//! when the user opens the app. The device that asks therefore asks the push
//! gateway itself. The account's homeserver lists the account's pushers to
//! its own devices alone; those that push to Dirac through Dirac's gateway
//! get a push that says nothing but to look, and the phone then fetches the
//! request from the homeserver (`Active::look_for_request`).
//!
//! The gateway learns what it learns from a homeserver's push: the phone's
//! push token and the account's random tag on it. Only a Dirac phone can be
//! woken so, and only by a device that runs Dirac.

use std::{collections::HashSet, time::Duration};

use matrix_sdk::{
    Client,
    config::RequestConfig,
    reqwest,
    ruma::{
        DeviceId,
        api::client::push::{Pusher, PusherKind, get_pushers},
    },
};
use serde_json::{Value, json};

use crate::{account::pushers, push::GATEWAY_URL};

/// What tells the gateway, and the phone, what the push is for.
const WAKE: &str = "verification";
/// How long the homeserver and the gateway get each: the request itself is
/// out already, and lives ten minutes.
const PATIENCE: Duration = Duration::from_secs(20);
/// The most devices the gateway takes in one request.
const MAX_DEVICES: usize = 24;

/// Wakes the account's phones but this one; with `asked`, that device alone,
/// where its pusher says which one it is. What fails is only logged: the
/// phone asks once its app opens.
pub(super) async fn wake_phones(client: &Client, asked: Option<&DeviceId>) {
    let listed = client
        .send(get_pushers::v3::Request::new())
        .with_request_config(RequestConfig::new().timeout(PATIENCE).disable_retry())
        .await;
    let listed = match listed {
        Ok(listed) => listed.pushers,
        Err(error) => {
            tracing::debug!(%error, "could not list the account's phones to wake");
            return;
        }
    };
    for (url, body) in pushes(
        &listed,
        client.device_id(),
        asked,
        pushers::overrides_allowed(),
    ) {
        let request = request(&client.http_client().raw_for_bodies(), &url, &body);
        match request.send().await {
            Ok(_) => tracing::debug!("asked the push gateway to wake the account's phones"),
            Err(error) => {
                tracing::debug!(error = %error.without_url(), "could not wake the account's phones");
            }
        }
    }
}

fn request(http: &reqwest::Client, url: &str, body: &Value) -> reqwest::RequestBuilder {
    let request = http.post(url).body(body.to_string());
    // A page may send this type to another site without asking it first. It is
    // sent even where the answer is kept from the page, which is an error here.
    // (Not `no-cors`: reqwest panics at an answer of that mode, which has no
    // address.)
    #[cfg(target_family = "wasm")]
    let request = request.header("content-type", "text/plain");
    #[cfg(not(target_family = "wasm"))]
    let request = request
        .header("content-type", "application/json")
        .timeout(PATIENCE);
    request
}

/// What to send to which gateway: Dirac's own, or with `overrides` (a test
/// build) any.
fn pushes(
    listed: &[Pusher],
    own: Option<&DeviceId>,
    asked: Option<&DeviceId>,
    overrides: bool,
) -> Vec<(String, Value)> {
    struct Phone<'a> {
        url: &'a str,
        device: &'a str,
        entry: Value,
    }
    let phones: Vec<Phone<'_>> = listed
        .iter()
        .filter_map(|pusher| {
            let PusherKind::Http(data) = &pusher.kind else {
                return None;
            };
            let app_id = pusher.ids.app_id.as_str();
            let ours = overrides || (data.url == GATEWAY_URL && pushers::is_app_id(app_id));
            let tag = data.data.get("tag").and_then(Value::as_str)?;
            // A pusher names the device that set it (`pushers::set`).
            let device = pusher.device_display_name.as_str();
            (ours && own.is_none_or(|own| own != device)).then(|| Phone {
                url: &data.url,
                device,
                entry: json!({
                    "app_id": app_id,
                    "pushkey": pusher.ids.pushkey,
                    "data": { "tag": tag },
                }),
            })
        })
        .collect();
    let named = asked.filter(|asked| phones.iter().any(|phone| *asked == phone.device));
    let phones: Vec<_> = phones
        .into_iter()
        .filter(|phone| named.is_none_or(|asked| asked == phone.device))
        .collect();
    let urls: HashSet<&str> = phones.iter().map(|phone| phone.url).collect();
    urls.into_iter()
        .flat_map(|url| {
            let entries: Vec<&Value> = phones
                .iter()
                .filter(|phone| phone.url == url)
                .map(|phone| &phone.entry)
                .collect();
            entries
                .chunks(MAX_DEVICES)
                .map(|devices| {
                    let body = json!({ "notification": { "wake": WAKE, "devices": devices } });
                    (url.to_owned(), body)
                })
                .collect::<Vec<_>>()
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use matrix_sdk::ruma::{
        api::client::push::{PusherIds, PusherInit},
        device_id,
        push::HttpPusherData,
    };

    use super::*;

    fn pusher(device: &str, app_id: &str, url: &str, tag: Option<&str>) -> Pusher {
        let mut data = HttpPusherData::new(url.to_owned());
        if let Some(tag) = tag {
            data.data.insert("tag".to_owned(), tag.into());
        }
        PusherInit {
            ids: PusherIds::new(format!("token-{device}"), app_id.to_owned()),
            kind: PusherKind::Http(data),
            app_display_name: "Dirac".to_owned(),
            device_display_name: device.to_owned(),
            profile_tag: None,
            lang: "en".to_owned(),
        }
        .into()
    }

    fn devices(pushes: &[(String, Value)]) -> Vec<&str> {
        pushes
            .iter()
            .flat_map(|(_, body)| body["notification"]["devices"].as_array().unwrap())
            .map(|device| device["pushkey"].as_str().unwrap())
            .collect()
    }

    #[test]
    fn only_the_account_s_other_dirac_phones_are_woken() {
        let listed = [
            pusher("PHONE", "chat.dirac", GATEWAY_URL, Some("tag-1")),
            pusher("TABLET", "chat.dirac.dev", GATEWAY_URL, Some("tag-2")),
            pusher("SELF", "chat.dirac", GATEWAY_URL, Some("tag-3")),
            pusher("OTHERAPP", "org.example.app", GATEWAY_URL, Some("tag-4")),
            pusher(
                "ELSEWHERE",
                "chat.dirac",
                "https://push.example.org/_matrix/push/v1/notify",
                Some("tag-5"),
            ),
            pusher("UNTAGGED", "chat.dirac", GATEWAY_URL, None),
        ];
        let own = Some(device_id!("SELF"));
        let all = pushes(&listed, own, None, false);
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].0, GATEWAY_URL);
        assert_eq!(devices(&all), ["token-PHONE", "token-TABLET"]);
        // Nothing but to look: no room, no event, no count, no device.
        assert_eq!(
            all[0].1,
            json!({"notification": {"wake": "verification", "devices": [
                {"app_id": "chat.dirac", "pushkey": "token-PHONE", "data": {"tag": "tag-1"}},
                {"app_id": "chat.dirac.dev", "pushkey": "token-TABLET", "data": {"tag": "tag-2"}},
            ]}})
        );
        // One device asked: only it, where a pusher names it.
        let one = pushes(&listed, own, Some(device_id!("TABLET")), false);
        assert_eq!(devices(&one), ["token-TABLET"]);
        let unnamed = pushes(&listed, own, Some(device_id!("LAPTOP")), false);
        assert_eq!(devices(&unnamed).len(), 2);
        assert!(pushes(&listed[2..], own, None, false).is_empty());
    }
}
