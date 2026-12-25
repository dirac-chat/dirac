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
//! The push proves nothing, and the phone takes nothing from it: it shows a
//! request only once the homeserver has handed it one of another device of
//! its own account. Once the request ended, the phones are woken again, so
//! that their notification goes.
//!
//! The gateway learns what it learns from a homeserver's push: the phone's
//! push token and the account's random tag on it; and, as it is this device
//! that calls it, the address it calls from. The call takes the way every
//! request of the account takes: through the proxy the user set, and from
//! the Dirac server, where the backend runs on one. Only a Dirac phone can be
//! woken so, and only by a device that runs Dirac.

use std::{collections::HashSet, time::Duration};

use futures_util::StreamExt;
use matrix_sdk::{
    Client,
    config::RequestConfig,
    encryption::verification::{VerificationRequest, VerificationRequestState},
    ruma::{
        DeviceId, OwnedDeviceId,
        api::client::push::{Pusher, PusherKind, get_pushers},
        events::key::verification::cancel::CancelCode,
    },
    sleep::sleep,
};
use serde_json::{Value, json};

use crate::push::{self, GATEWAY_URL};

/// What tells the gateway, and the phone, what the push is for.
const WAKE: &str = "verification";
/// How long the homeserver and the gateway get each: the request itself is
/// out already, and lives ten minutes.
const PATIENCE: Duration = Duration::from_secs(20);
/// How long the homeserver gets to take in that a request ended before the
/// phones are told to look.
const SETTLE: Duration = Duration::from_secs(2);
/// The most devices the gateway takes in one request.
const MAX_DEVICES: usize = 24;

/// Whom a wake is for.
#[derive(Clone, Copy, Default)]
struct For<'a> {
    /// That device alone, where its pusher says which one it is.
    asked: Option<&'a DeviceId>,
    /// All but this one, which answered the request and knows.
    answered: Option<&'a DeviceId>,
    /// Whether the request ended: what is left to do can wait until Android
    /// next lets the phone work.
    ended: bool,
}

/// Wakes the account's phones but this one for `request`, just sent, and
/// again once it ended; with `asked`, that device alone. What fails is only
/// logged: the phone asks once its app opens.
pub(super) async fn wake_for(
    client: &Client,
    request: VerificationRequest,
    asked: Option<&DeviceId>,
) {
    let who = For {
        asked,
        ..For::default()
    };
    if !wake_phones(client, who).await {
        return;
    }
    let Some(answered) = ended(&request).await else {
        return;
    };
    sleep(SETTLE).await;
    let who = For {
        asked,
        answered: answered.as_deref(),
        ended: true,
    };
    wake_phones(client, who).await;
}

/// Waits until the request waits for no answer any more, and says which
/// device answered it, if one did. None when nobody needs to be told: it ran
/// out, which the phones see for themselves.
async fn ended(request: &VerificationRequest) -> Option<Option<OwnedDeviceId>> {
    let mut changes = request.changes();
    let mut state = request.state();
    loop {
        match state {
            VerificationRequestState::Created { .. }
            | VerificationRequestState::Requested { .. } => {}
            VerificationRequestState::Ready {
                other_device_data, ..
            } => return Some(Some(other_device_data.device_id().to_owned())),
            VerificationRequestState::Cancelled(info)
                if *info.cancel_code() == CancelCode::Timeout =>
            {
                return None;
            }
            _ => return Some(None),
        }
        state = changes.next().await?;
    }
}

/// Whether there was any phone to wake.
async fn wake_phones(client: &Client, who: For<'_>) -> bool {
    let listed = client
        .send(get_pushers::v3::Request::new())
        .with_request_config(RequestConfig::new().timeout(PATIENCE).disable_retry())
        .await;
    let listed = match listed {
        Ok(listed) => listed.pushers,
        Err(error) => {
            tracing::debug!(%error, "could not list the account's phones to wake");
            return false;
        }
    };
    let pushes = pushes(&listed, client.device_id(), who, push::overrides_allowed());
    let any = !pushes.is_empty();
    for (url, body) in pushes {
        post(client, &url, &body).await;
    }
    any
}

/// Over the client of the account's own requests, which goes through the
/// proxy the user set.
#[cfg(not(target_family = "wasm"))]
async fn post(client: &Client, url: &str, body: &Value) {
    let request = client.http_client().raw_for_bodies().post(url);
    let sent = request
        .header("content-type", "application/json")
        .body(body.to_string())
        .timeout(PATIENCE)
        .send()
        .await;
    match sent {
        Ok(_) => tracing::debug!("asked the push gateway to wake the account's phones"),
        Err(error) => {
            tracing::debug!(error = %error.without_url(), "could not wake the account's phones");
        }
    }
}

/// A request a page may send to another site without asking it first. It
/// carries no cookie and no referrer, and the page learns nothing of the
/// answer. Firefox and Safari leave the site's address out of `Origin` as
/// well; Chromium always names it there.
#[cfg(target_family = "wasm")]
async fn post(_client: &Client, url: &str, body: &Value) {
    use wasm_bindgen::{JsCast, JsValue};
    use web_sys::{ReferrerPolicy, RequestCredentials, RequestInit, RequestMode};

    let init = RequestInit::new();
    init.set_method("POST");
    init.set_mode(RequestMode::NoCors);
    init.set_credentials(RequestCredentials::Omit);
    init.set_referrer_policy(ReferrerPolicy::NoReferrer);
    init.set_body(&JsValue::from_str(&body.to_string()));
    // Both a page and a worker have it, on objects of different types.
    let sent = js_sys::Reflect::get(&js_sys::global(), &"fetch".into())
        .and_then(|fetch| fetch.dyn_into::<js_sys::Function>())
        .and_then(|fetch| fetch.call2(&js_sys::global(), &url.into(), &init))
        .map(|answer| js_sys::Promise::resolve(&answer));
    let sent = match sent {
        Ok(answer) => wasm_bindgen_futures::JsFuture::from(answer).await,
        Err(error) => Err(error),
    };
    match sent {
        Ok(_) => tracing::debug!("asked the push gateway to wake the account's phones"),
        Err(_) => tracing::debug!("could not wake the account's phones"),
    }
}

/// What to send to which gateway: Dirac's own, or with `overrides` (a test
/// build) any.
fn pushes(
    listed: &[Pusher],
    own: Option<&DeviceId>,
    who: For<'_>,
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
            let ours = overrides || (data.url == GATEWAY_URL && push::is_app_id(app_id));
            let tag = data.data.get("tag").and_then(Value::as_str)?;
            // A pusher names the device that set it (`pushers::set`).
            let device = pusher.device_display_name.as_str();
            let mut said = json!({ "tag": tag });
            // Which of Apple's two push services has the token.
            if let Some(environment) = data.data.get("environment") {
                said["environment"] = environment.clone();
            }
            (ours && own.is_none_or(|own| own != device)).then(|| Phone {
                url: &data.url,
                device,
                entry: json!({
                    "app_id": app_id,
                    "pushkey": pusher.ids.pushkey,
                    "data": said,
                }),
            })
        })
        .collect();
    let named = who
        .asked
        .filter(|asked| phones.iter().any(|phone| *asked == phone.device));
    let phones: Vec<_> = phones
        .into_iter()
        .filter(|phone| named.is_none_or(|asked| asked == phone.device))
        .filter(|phone| who.answered.is_none_or(|knows| knows != phone.device))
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
                    let mut notification = json!({ "wake": WAKE, "devices": devices });
                    if who.ended {
                        notification["prio"] = "low".into();
                    }
                    let body = json!({ "notification": notification });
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

    /// The gateway needs to know which of Apple's two services has the token.
    #[test]
    fn an_iphone_is_woken_through_the_service_that_has_its_token() {
        let mut data = HttpPusherData::new(GATEWAY_URL.to_owned());
        data.data.insert("tag".to_owned(), "tag-1".into());
        data.data.insert("environment".to_owned(), "sandbox".into());
        let mut phone = pusher("PHONE", "chat.dirac.dev.ios", GATEWAY_URL, None);
        phone.kind = PusherKind::Http(data);
        assert_eq!(
            pushes(&[phone], None, For::default(), false)[0].1["notification"]["devices"],
            json!([{
                "app_id": "chat.dirac.dev.ios",
                "pushkey": "token-PHONE",
                "data": {"tag": "tag-1", "environment": "sandbox"},
            }])
        );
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
        let all = pushes(&listed, own, For::default(), false);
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
        let asking = |asked| For {
            asked: Some(asked),
            ..For::default()
        };
        let one = pushes(&listed, own, asking(device_id!("TABLET")), false);
        assert_eq!(devices(&one), ["token-TABLET"]);
        let unnamed = pushes(&listed, own, asking(device_id!("LAPTOP")), false);
        assert_eq!(devices(&unnamed).len(), 2);
        assert!(pushes(&listed[2..], own, For::default(), false).is_empty());
        // Once it ended, those that did not answer it, in their own time.
        let who = For {
            answered: Some(device_id!("PHONE")),
            ended: true,
            ..For::default()
        };
        let ended = pushes(&listed, own, who, false);
        assert_eq!(devices(&ended), ["token-TABLET"]);
        assert_eq!(ended[0].1["notification"]["prio"], "low");
        // The one asked answered: nobody is left to tell.
        let who = For {
            asked: who.answered,
            ..who
        };
        assert!(pushes(&listed, own, who, false).is_empty());
    }

    /// The whole way: the homeserver lists the phones, and the gateway is
    /// asked through the proxy the user set, and nothing goes around it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_gateway_is_asked_through_the_proxy_the_user_set() {
        use std::sync::{Arc, Mutex};
        use tokio::{
            io::{AsyncReadExt, AsyncWriteExt},
            net::TcpListener,
        };

        /// What arrives on each connection first; answers with `answer`.
        async fn listening(answer: String) -> (u16, Arc<Mutex<Vec<String>>>) {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let heard = Arc::new(Mutex::new(Vec::new()));
            let hears = heard.clone();
            tokio::spawn(async move {
                while let Ok((mut socket, _)) = listener.accept().await {
                    let mut first = vec![0u8; 4096];
                    let read = socket.read(&mut first).await.unwrap_or(0);
                    hears
                        .lock()
                        .unwrap()
                        .push(String::from_utf8_lossy(&first[..read]).into_owned());
                    let _ = socket.write_all(answer.as_bytes()).await;
                }
            });
            (port, heard)
        }

        let pushers = json!({"pushers": [{
            "app_id": "chat.dirac",
            "pushkey": "token",
            "kind": "http",
            "app_display_name": "Dirac",
            "device_display_name": "PHONE",
            "lang": "en",
            "data": {"url": GATEWAY_URL, "format": "event_id_only", "tag": "tag"},
        }]})
        .to_string();
        let (homeserver, asked) = listening(format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{pushers}",
            pushers.len()
        ))
        .await;
        // The proxy refuses, so that nothing leaves the test.
        let (proxy, proxied) =
            listening("HTTP/1.1 502 No\r\nContent-Length: 0\r\n\r\n".to_owned()).await;
        let builder = Client::builder()
            .homeserver_url(format!("http://localhost:{homeserver}"))
            .server_versions([matrix_sdk::ruma::api::MatrixVersion::V1_11]);
        let proxy = Some(format!("http://127.0.0.1:{proxy}"));
        let client = crate::transport::configure_where(true, builder, proxy)
            .unwrap()
            .build()
            .await
            .unwrap();
        matrix_sdk::test_utils::set_client_session(&client).await;

        assert!(wake_phones(&client, For::default()).await);
        // A connection opened beside the one that was used stays empty.
        let asked = asked.lock().unwrap();
        assert!(asked.iter().any(|request| request.contains("/pushers")));
        let proxied = proxied.lock().unwrap();
        assert!(
            !proxied.is_empty(),
            "the gateway was not asked through the proxy"
        );
        for connection in proxied.iter() {
            assert!(
                connection.starts_with("CONNECT push.dirac.chat:443 "),
                "{connection}"
            );
        }
    }
}
