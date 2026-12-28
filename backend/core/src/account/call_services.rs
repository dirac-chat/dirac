//! The call services of others: the one place where this app opens an
//! address another participant of a call wrote (feature `own-calls`).
//!
//! In a call everybody publishes to the media server of their own homeserver,
//! and whoever wants to hear them asks the call service their membership
//! names (`livekit_service_url`) for a token, showing it an OpenID token of
//! the account. Element Call does that from its frame. Here it is done under
//! these rules, all of them in this file but the last:
//!
//! - Only for the memberships `call_members` counts as in the call: the
//!   caller gives no others.
//! - Only over https, and to a public address, by number as by every address
//!   its name resolves to. A service the account's own homeserver offers may
//!   be on the user's network, and without TLS on this very device
//!   ([`Service::of`]).
//! - No redirect is followed, nothing is sent twice by itself; no cookie,
//!   `Referer` or access token is sent; the certificate is checked as
//!   anywhere else.
//! - A service has [`ASK_WAIT`] for its whole answer, of [`MOST_BYTES`] at
//!   most. What it answers is taken apart, and only an address and a token
//!   made of nothing else go on.
//! - The OpenID token is one the caller asked the homeserver for, for this
//!   service and this time alone. Nothing here logs it, or the answer.
//! - How many places are asked, and how often, is limited ([`Book`]), so
//!   that a crowd of invented memberships cannot make the app call many
//!   servers, or one of them often.
//! - The media server the answer names is held to the same addresses, by
//!   number here and by name by the host's media client, which is told so
//!   ([`Admission::elsewhere`]) and checks what it connects to.

use std::{
    collections::{BTreeSet, HashMap, HashSet, VecDeque},
    sync::Mutex,
    time::Duration,
};

use matrix_sdk::timeout::timeout;
use serde_json::{Value, json};
use url::Url;
use zeroize::Zeroizing;

use super::call_members::{ROOM_CALL_SLOT, is_livekit_kind, livekit_transport};
use crate::transport::{LinkedAsk, linked_destination, linked_poster, resolves_public, secure};

/// The time a service has to answer, connecting and reading included, at
/// whichever of its endpoints.
const ASK_WAIT: Duration = Duration::from_secs(10);
/// The longest answer read.
const MOST_BYTES: usize = 64 * 1024;
/// The longest address taken from a membership or an answer.
const LONGEST_ADDRESS: usize = 2048;
/// The longest token taken from an answer.
const LONGEST_TOKEN: usize = 16 * 1024;
/// The places of others a call uses at a time.
const MOST_PLACES: usize = 16;
/// The different places one user's memberships can name in one call.
const MOST_PER_USER: usize = 3;
/// How often places of others are asked within [`ASKS_IN_MS`], all together;
/// those that were asked before only while there are fewer than
/// [`MOST_ASKED_AGAIN`], which leaves some for whoever comes. One whose media
/// server held a connection in this call is not counted.
const MOST_ASKS: usize = 60;
const MOST_ASKED_AGAIN: usize = 40;
const ASKS_IN_MS: u64 = 10 * 60_000;
/// The pauses before a place that failed is asked again; the last one goes
/// on. One whose media server held a connection for [`HELD_MS`] is asked at
/// once the first time, and then in the same row: only one that held for
/// [`STEADY_MS`] begins anew.
const PAUSES_MS: [u64; 5] = [5_000, 15_000, 45_000, 135_000, 300_000];
pub(crate) const HELD_MS: u64 = 30_000;
const STEADY_MS: u64 = 10 * 60_000;
/// The same for the place this device publishes at: longer by this each time,
/// so many times.
const OWN_PAUSE_MS: u64 = 1_000;
const MOST_OWN_PAUSES: u64 = 10;

/// A call service that may be asked.
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub(crate) struct Service {
    /// Without a slash at the end.
    address: String,
    /// The account's own homeserver offers it.
    own: bool,
}

impl Service {
    /// The service at the address `named` by a membership; `offered` are the
    /// addresses the account's own homeserver offers. None when it is not to
    /// be opened.
    fn of(named: &str, offered: &[String]) -> Option<Self> {
        let url = plain(named)?;
        let own = offered
            .iter()
            .any(|offer| plain(offer).as_ref() == Some(&url));
        may_open(&url, own).then(|| Self {
            address: url.as_str().trim_end_matches('/').to_owned(),
            own,
        })
    }
}

/// An http(s) address that endpoints can be appended to as text, in the one
/// form every way of writing it has.
fn plain(named: &str) -> Option<Url> {
    if named.len() > LONGEST_ADDRESS {
        return None;
    }
    let mut url = Url::parse(named).ok()?;
    let plain = matches!(url.scheme(), "http" | "https")
        && url.has_host()
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none();
    if !plain {
        return None;
    }
    if let Some(name) = url.host_str().and_then(|name| name.strip_suffix('.')) {
        let name = name.to_owned();
        url.set_host(Some(&name)).ok()?;
    }
    let path = url.path().trim_end_matches('/').to_owned();
    url.set_path(&path);
    Some(url)
}

/// Whether `url` may be opened: https, and not this device or a private
/// network, as far as the address itself says (a name is checked again on
/// what it resolves to). What the account's `own` homeserver offers may be
/// there, and needs no TLS on this device itself.
fn may_open(url: &Url, own: bool) -> bool {
    if own {
        secure(url)
    } else {
        linked_destination(url, LinkedAsk::ByTheApp).is_ok()
    }
}

/// The address of a media server, held to what a call service is held to. As
/// it is taken apart here, and not as it was written: whoever connects may
/// read the same text as another address.
fn media_server(named: &str, own: bool) -> Option<String> {
    let web = match named.split_once("://")? {
        ("wss" | "https", rest) => format!("https://{rest}"),
        ("ws" | "http", rest) => format!("http://{rest}"),
        _ => return None,
    };
    let url = plain(&web)?;
    let socket = url.as_str().trim_end_matches('/').replacen("http", "ws", 1);
    may_open(&url, own).then_some(socket)
}

/// A media server a membership names itself (MSC4195), for which the
/// account's own homeserver gives the token.
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub(crate) struct Named {
    /// As it is named, for the homeserver, which compares it.
    pub named: String,
    /// The homeserver it goes with.
    pub server_name: String,
    /// To connect to.
    pub url: String,
    own: bool,
}

impl Named {
    fn of(focus: &Value, advertiser: &str, offered: &[String]) -> Option<Self> {
        let (named, server_name) = livekit_transport(focus, advertiser)?;
        let own = offered
            .iter()
            .filter_map(|offer| media_server(offer, true))
            .any(|offer| media_server(&named, true).as_ref() == Some(&offer));
        Some(Self {
            url: media_server(&named, own)?,
            named,
            server_name,
            own,
        })
    }

    /// With the token the homeserver gave for it.
    pub(crate) fn admission(&self, token: &str) -> Option<Admission> {
        Some(Admission {
            url: self.url.clone(),
            token: jwt(token)?,
            elsewhere: !self.own,
        })
    }
}

/// The way to somebody's media server. Two that are equal are one: this is
/// what is counted, paused and asked by.
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub(crate) enum Place {
    /// Where this device publishes ([`Home`]).
    Own,
    Service(Service),
    Named(Named),
}

/// What the account's own homeserver offers, and which of it this device
/// publishes at.
pub(crate) struct Home {
    services: Vec<String>,
    servers: Vec<String>,
    pub service: Option<Service>,
    pub named: Option<Named>,
}

impl Home {
    /// `transport` is the one of `offered` this device's membership names.
    /// None when nothing in it may be opened.
    pub(crate) fn new(transport: &Value, user_id: &str, offered: &[Value]) -> Option<Self> {
        let all = |key: &str| -> Vec<String> {
            let named = offered.iter().filter_map(|offer| offer.get(key)?.as_str());
            named.map(str::to_owned).collect()
        };
        let mut home = Self {
            services: all("livekit_service_url"),
            servers: all("url"),
            service: None,
            named: None,
        };
        home.service = home.service_of(transport);
        home.named = Named::of(transport, user_id, &home.servers);
        (home.service.is_some() || home.named.is_some()).then_some(home)
    }

    fn service_of(&self, focus: &Value) -> Option<Service> {
        let named = focus.get("livekit_service_url")?.as_str()?;
        Service::of(named, &self.services)
    }

    /// The way to the media server `advertiser` names in this LiveKit focus.
    /// The service counts where one names both: it is what most name, and
    /// whatever stands beside it makes no second place of it. None when
    /// nothing in the focus may be opened.
    pub(crate) fn place(&self, focus: &Value, advertiser: &str) -> Option<Place> {
        if !is_livekit_kind(focus) {
            return None;
        }
        if let Some(service) = self.service_of(focus) {
            return Some(if self.service.as_ref() == Some(&service) {
                Place::Own
            } else {
                Place::Service(service)
            });
        }
        let named = Named::of(focus, advertiser, &self.servers)?;
        let own = self.named.as_ref().is_some_and(|own| own.url == named.url);
        Some(if own { Place::Own } else { Place::Named(named) })
    }
}

/// Which places a call asks, and when: one per call. Times are in
/// milliseconds and never go back. The own place is not counted, and its
/// pauses stay short: without it there is no call.
#[derive(Default)]
pub(crate) struct Book {
    by_user: HashMap<String, BTreeSet<Place>>,
    /// Those in use.
    taken: HashSet<Place>,
    /// Those whose media server held a connection for a while in this call.
    good: HashSet<Place>,
    failed: HashMap<Place, Failed>,
    asked: HashSet<Place>,
    asks: VecDeque<u64>,
}

#[derive(Default)]
struct Failed {
    times: u64,
    again_at: u64,
}

impl Book {
    /// Of the places `named` by the users in the call, those to be used, each
    /// once. When there are too many, those in use stay, then comes one of
    /// each user in the order given, then their others, and last the ones
    /// that fail, whichever failed the least first. One not taken is as if
    /// its members sent nothing.
    pub(crate) fn admit<'a>(
        &mut self,
        named: impl IntoIterator<Item = (&'a str, Place)>,
    ) -> Vec<Place> {
        let mut of_user: HashMap<&str, u64> = HashMap::new();
        // By the best of those who name it.
        let mut ranks: HashMap<Place, (u8, u64, usize)> = HashMap::new();
        for (order, (user, place)) in named.into_iter().enumerate() {
            if place == Place::Own {
                continue;
            }
            let theirs = self.by_user.entry(user.to_owned()).or_default();
            if !theirs.contains(&place) {
                if theirs.len() >= MOST_PER_USER {
                    continue;
                }
                theirs.insert(place.clone());
            }
            let nth = of_user.entry(user).or_default();
            let fails = self
                .failed
                .get(&place)
                .filter(|_| !self.good.contains(&place));
            let rank = match (fails, self.taken.contains(&place)) {
                (None, true) => (0, 0, order),
                (None, false) => (1, *nth, order),
                (Some(failed), _) => (2, failed.times, order),
            };
            *nth += 1;
            let best = ranks.entry(place).or_insert(rank);
            *best = rank.min(*best);
        }
        let mut places: Vec<(Place, _)> = ranks.into_iter().collect();
        places.sort_by_key(|(_, rank)| *rank);
        places.truncate(MOST_PLACES);
        let places: Vec<Place> = places.into_iter().map(|(place, _)| place).collect();
        self.taken = places.iter().cloned().collect();
        places
    }

    /// Whether `place` may be asked now, which then counts as asked; if not,
    /// when to look again.
    pub(crate) fn may_ask(&mut self, place: &Place, now: u64) -> Result<(), u64> {
        if let Some(failed) = self.failed.get(place)
            && failed.again_at > now
        {
            return Err(failed.again_at);
        }
        if *place == Place::Own || self.good.contains(place) {
            return Ok(());
        }
        while self.asks.front().is_some_and(|at| at + ASKS_IN_MS <= now) {
            self.asks.pop_front();
        }
        let most = if self.asked.contains(place) {
            MOST_ASKED_AGAIN
        } else {
            MOST_ASKS
        };
        if let Some(over) = self.asks.len().checked_sub(most) {
            return Err(self.asks[over] + ASKS_IN_MS);
        }
        self.asks.push_back(now);
        self.asked.insert(place.clone());
        Ok(())
    }

    /// The place gave no token, or its media server did not hold the
    /// connection: it is asked again after a pause that grows each time,
    /// whichever membership names it then. Says when.
    pub(crate) fn failed(&mut self, place: &Place, now: u64) -> u64 {
        let failed = self.failed.entry(place.clone()).or_default();
        failed.times += 1;
        let pause = if *place == Place::Own {
            OWN_PAUSE_MS * failed.times.min(MOST_OWN_PAUSES)
        } else {
            let nth = usize::try_from(failed.times - 1).unwrap_or(usize::MAX);
            PAUSES_MS[nth.min(PAUSES_MS.len() - 1)]
        };
        failed.again_at = now + pause;
        failed.again_at
    }

    /// Its media server has held the connection for [`HELD_MS`].
    pub(crate) fn held(&mut self, place: &Place) {
        self.good.insert(place.clone());
    }

    /// Its media server let go of a connection that was up for `lasted`, which
    /// is [`HELD_MS`] at least: when to ask again.
    pub(crate) fn dropped(&mut self, place: &Place, lasted: u64, now: u64) -> u64 {
        self.held(place);
        if lasted >= STEADY_MS || *place == Place::Own {
            self.failed.remove(place);
        }
        if self.failed.contains_key(place) {
            return self.failed(place, now);
        }
        let first = Failed {
            times: 1,
            again_at: now,
        };
        self.failed.insert(place.clone(), first);
        now
    }

    /// This device was cut off and has its own media server back: what could
    /// not be reached meanwhile is tried `at` this time, once.
    pub(crate) fn back(&mut self, at: u64) {
        for failed in self.failed.values_mut() {
            failed.again_at = failed.again_at.min(at);
        }
    }
}

/// Who asks, for the media of which call.
pub(crate) struct Asking<'a> {
    pub room_id: &'a str,
    pub user_id: &'a str,
    pub device_id: &'a str,
    pub member_id: &'a str,
}

/// Where to connect, and with what.
#[derive(Debug)]
pub(crate) struct Admission {
    pub url: String,
    pub token: Zeroizing<String>,
    /// It is not the account's own homeserver's: whoever connects goes to
    /// public addresses only, checking each it is about to connect to, and
    /// follows no redirect.
    pub elsewhere: bool,
}

/// Why a service gave no token. Says nothing of what was sent or answered.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum NoToken {
    /// Not at an address to be opened.
    Refused,
    NoAnswer,
    Status(u16),
    Unreadable,
}

impl std::fmt::Display for NoToken {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Refused => f.write_str("the call service is not at an address to be opened"),
            Self::NoAnswer => f.write_str("the call service did not answer"),
            Self::Status(status) => write!(f, "the call service answered {status}"),
            Self::Unreadable => f.write_str("the call service's answer cannot be read"),
        }
    }
}

/// The services of a call that were seen to have the newer endpoint alone.
#[derive(Default)]
pub(crate) struct Newer(Mutex<HashSet<Service>>);

/// Asks `service` for a token, showing it `openid`: an OpenID token as the
/// homeserver gave it for this request alone.
///
/// The older endpoint goes first: it admits this device under the name others
/// look for with a membership that names a service, its user and device. The
/// newer one is asked where the older is not there, and then alone.
pub(crate) async fn ask(
    service: &Service,
    asking: &Asking<'_>,
    openid: &Value,
    proxy: Option<String>,
    newer: &Newer,
) -> Result<Admission, NoToken> {
    let openid = json!({
        "access_token": openid["access_token"], "token_type": openid["token_type"],
        "matrix_server_name": openid["matrix_server_name"], "expires_in": openid["expires_in"],
    });
    let asked = async {
        if !newer.0.lock().unwrap().contains(service) {
            let body = json!({
                "room": asking.room_id, "openid_token": openid, "device_id": asking.device_id,
            });
            match post(service, "sfu/get", &body, proxy.clone()).await {
                Err(NoToken::Status(404 | 405)) => {}
                answer => return answer,
            }
        }
        let body = json!({
            "room_id": asking.room_id, "slot_id": ROOM_CALL_SLOT, "openid_token": openid,
            "member": {
                "id": asking.member_id, "claimed_user_id": asking.user_id,
                "claimed_device_id": asking.device_id,
            },
        });
        let answer = post(service, "get_token", &body, proxy).await;
        let mut known = newer.0.lock().unwrap();
        if answer.is_ok() {
            known.insert(service.clone());
        } else {
            known.remove(service);
        }
        answer
    };
    let answer = timeout(asked, ASK_WAIT)
        .await
        .map_err(|_| NoToken::NoAnswer)??;
    let text = |key: &str| {
        let text = answer.get(key).and_then(Value::as_str);
        text.ok_or(NoToken::Unreadable)
    };
    Ok(Admission {
        token: jwt(text("jwt")?).ok_or(NoToken::Unreadable)?,
        url: media_server(text("url")?, service.own).ok_or(NoToken::Refused)?,
        elsewhere: !service.own,
    })
}

/// `text`, if it looks like a token of a media server: it goes into a
/// request's head.
fn jwt(text: &str) -> Option<Zeroizing<String>> {
    let part = |part: &str| {
        let letter = |byte: u8| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_');
        !part.is_empty() && part.bytes().all(letter)
    };
    let good = text.len() <= LONGEST_TOKEN && text.split('.').count() == 3;
    (good && text.split('.').all(part)).then(|| Zeroizing::new(text.to_owned()))
}

async fn post(
    service: &Service,
    endpoint: &str,
    body: &Value,
    proxy: Option<String>,
) -> Result<Value, NoToken> {
    let url = Url::parse(&format!("{}/{endpoint}", service.address));
    let url = url.map_err(|_| NoToken::Refused)?;
    // Without TLS it is on this device: no proxy is to read it.
    let proxy = proxy.filter(|_| url.scheme() == "https");
    if !service.own && proxy.is_some() {
        // The proxy resolves the name; without one the client's resolver
        // checks the very addresses it connects to.
        resolves_public(&url).await.map_err(|_| NoToken::Refused)?;
    }
    let client = linked_poster(proxy, !service.own).map_err(|_| NoToken::NoAnswer)?;
    let mut answer = client
        .post(url)
        .header("content-type", "application/json")
        .body(body.to_string())
        .send()
        .await
        .map_err(|_| NoToken::NoAnswer)?;
    if !answer.status().is_success() {
        return Err(NoToken::Status(answer.status().as_u16()));
    }
    let mut read = Zeroizing::new(Vec::new());
    while let Some(part) = answer.chunk().await.map_err(|_| NoToken::NoAnswer)? {
        if read.len() + part.len() > MOST_BYTES {
            return Err(NoToken::Unreadable);
        }
        read.extend_from_slice(&part);
    }
    serde_json::from_slice(&read).map_err(|_| NoToken::Unreadable)
}

#[cfg(test)]
mod tests {
    use tokio::{
        io::{AsyncReadExt as _, AsyncWriteExt as _},
        net::TcpListener,
        sync::mpsc,
    };

    use super::*;

    fn other(name: &str) -> Service {
        Service::of(&format!("https://{name}"), &[]).unwrap()
    }

    #[test]
    fn only_public_https_addresses_of_others_are_opened() {
        for good in [
            "https://call.example.org",
            "https://call.example.org:8443/livekit/jwt/",
            "https://8.8.8.8",
        ] {
            assert!(Service::of(good, &[]).is_some(), "{good}");
        }
        for bad in [
            "http://call.example.org",
            "ftp://call.example.org",
            "https://user@call.example.org",
            "https://call.example.org/?a",
            "https://call.example.org/#a",
            "https://localhost",
            "https://a.localhost.",
            "https://127.0.0.1",
            "https://2130706433",
            "https://10.0.0.1",
            "https://192.168.50.1:8443",
            "https://100.64.0.1",
            "https://169.254.169.254/latest",
            "https://[::1]",
            "https://[fd00::1]",
            "https://[::ffff:10.0.0.1]",
            "call.example.org",
            "",
        ] {
            assert!(Service::of(bad, &[]).is_none(), "{bad}");
        }
        let long = format!("https://call.example.org/{}", "a".repeat(LONGEST_ADDRESS));
        assert!(Service::of(&long, &[]).is_none());
    }

    #[test]
    fn the_own_homeservers_service_may_be_on_the_users_network() {
        let offered = ["https://192.168.50.5:8090/".to_owned()];
        let own = Service::of("https://192.168.50.5:8090", &offered).unwrap();
        assert!(own.own);
        // Only that one, not its neighbors.
        for beside in [
            "https://192.168.50.5:8091",
            "https://192.168.50.5:8090/other",
            "https://192.168.50.6:8090",
        ] {
            assert!(Service::of(beside, &offered).is_none(), "{beside}");
        }
        // Without TLS on this device alone, where nobody else reads along.
        for (open, may) in [
            ("http://127.0.0.1:8090", true),
            ("http://localhost:8090", true),
            ("http://192.168.50.5:8090", false),
            ("http://call.example.org", false),
        ] {
            let offered = [open.to_owned()];
            assert_eq!(Service::of(open, &offered).is_some(), may, "{open}");
        }
    }

    #[test]
    fn one_service_has_one_name() {
        for written in [
            "https://call.example.org",
            "https://CALL.example.org:443/",
            "https://call.example.org.",
            "https://call.example.org.//",
            "https://call.exa\tmple.org",
        ] {
            assert_eq!(Service::of(written, &[]), Some(other("call.example.org")));
        }
    }

    #[test]
    fn the_media_server_is_held_to_what_its_service_is_held_to() {
        for bad in [
            "ws://sfu.example.org",
            "wss://127.0.0.1",
            "wss://10.1.2.3:7880",
            "wss://sfu.example.org?a=b",
            "sfu.example.org",
        ] {
            assert_eq!(media_server(bad, false), None, "{bad}");
        }
        assert!(media_server("ws://127.0.0.1:7880", true).is_some());
        assert!(media_server("wss://10.1.2.3:7880", true).is_some());
        assert_eq!(media_server("ws://10.1.2.3:7880", true), None);
        // As it was read here, whatever another reader makes of the text.
        for (written, read) in [
            (
                "wss://sfu.example.org/livekit/sfu/",
                "wss://sfu.example.org/livekit/sfu",
            ),
            ("https://sfu.example.org", "wss://sfu.example.org"),
            ("wss://010.0.0.1", "wss://8.0.0.1"),
            ("wss:///sfu.example\t.org\n", "wss://sfu.example.org"),
        ] {
            assert_eq!(media_server(written, false).as_deref(), Some(read));
        }
    }

    /// The place of the service at `name`.
    fn place(name: &str) -> Place {
        Place::Service(other(name))
    }

    fn focus(url: Option<&str>, service: Option<&str>) -> Value {
        json!({ "type": "livekit", "url": url, "livekit_service_url": service })
            .as_object()
            .map(|focus| {
                let named = focus.iter().filter(|(_, value)| !value.is_null());
                named
                    .map(|(key, value)| (key.clone(), value.clone()))
                    .collect()
            })
            .unwrap()
    }

    #[test]
    fn a_place_is_what_may_be_opened_of_a_focus() {
        let own = focus(Some("wss://10.0.0.2:7880"), Some("https://10.0.0.2:8090"));
        let beside = focus(None, Some("https://10.0.0.9"));
        let home = Home::new(&own, "@ada:example.org", &[own.clone(), beside.clone()]).unwrap();
        let of = |focus: Value| home.place(&focus, "@bob:example.net");
        // The own place, by either of its addresses, whatever stands beside.
        for own in [
            own,
            focus(Some("wss://10.0.0.2:7880/"), None),
            focus(None, Some("https://10.0.0.2:8090/")),
            focus(Some("wss://eve.example.net"), Some("https://10.0.0.2:8090")),
        ] {
            assert_eq!(of(own), Some(Place::Own));
        }
        // Another the own homeserver offers, on the user's network.
        assert!(matches!(of(beside), Some(Place::Service(service)) if service.own));
        // Somebody naming addresses there themselves.
        assert_eq!(of(focus(Some("wss://10.0.0.3"), None)), None);
        assert_eq!(of(focus(None, Some("https://10.0.0.3"))), None);
        // One good address of two is enough.
        let half = of(focus(
            Some("wss://sfu.example.net"),
            Some("http://10.0.0.3"),
        ));
        let Some(Place::Named(named)) = half else {
            panic!("{half:?}");
        };
        assert_eq!(
            (&*named.url, &*named.server_name),
            ("wss://sfu.example.net", "example.net")
        );
        assert!(named.admission("a.b.c").unwrap().elsewhere);
        // Not of another kind.
        let other = json!({ "type": "other", "livekit_service_url": "https://call.example.org" });
        assert_eq!(of(other), None);
    }

    #[test]
    fn a_service_is_one_place_whatever_is_named_beside_it() {
        let own = focus(None, Some("https://own.example.org"));
        let home = Home::new(&own, "@ada:example.org", std::slice::from_ref(&own)).unwrap();
        let named: Vec<_> = (0..1000)
            .map(|n| {
                let url = format!("wss://n{n}.example.net");
                let both = focus(Some(&url), Some("https://call.example.net"));
                (
                    "@eve:example.net",
                    home.place(&both, "@eve:example.net").unwrap(),
                )
            })
            .collect();
        assert_eq!(Book::default().admit(named), [place("call.example.net")]);
    }

    #[test]
    fn a_crowd_of_invented_memberships_reaches_few_places() {
        let mut book = Book::default();
        // One user, a thousand devices, each naming another service.
        let one = (0..1000).map(|n| ("@eve:example.org", place(&format!("n{n}.example.org"))));
        assert_eq!(book.admit(one).len(), MOST_PER_USER);
        // Nor three more with other memberships later.
        let later = (0..9).map(|n| ("@eve:example.org", place(&format!("m{n}.example.org"))));
        assert!(book.admit(later).is_empty());

        // Many users.
        let users: Vec<String> = (0..100).map(|n| format!("@u{n}:example.org")).collect();
        let many = users.iter().enumerate();
        let many = many.map(|(n, user)| (user.as_str(), place(&format!("s{n}.example.org"))));
        let taken = book.admit(many);
        assert_eq!(taken.len(), MOST_PLACES);
        assert_eq!(taken[0], place("s0.example.org"));

        // Everybody on one server is one place, and the own is not counted.
        let same = users
            .iter()
            .map(|user| (user.as_str(), place("same.example.org")));
        assert_eq!(book.admit(same).len(), 1);
        assert!(book.admit([("@u0:example.org", Place::Own)]).is_empty());
    }

    #[test]
    fn whoever_comes_does_not_push_out_the_places_in_use() {
        let real: Vec<String> = (0..10).map(|n| format!("@r{n}:example.org")).collect();
        let reals = || {
            let real = real.iter().enumerate();
            real.map(|(n, user)| (user.as_str(), place(&format!("real{n}.example.org"))))
        };
        let eve: Vec<String> = (0..18)
            .map(|n| format!("@e{}:example.net", n / 3))
            .collect();
        let eves = || {
            let eve = eve.iter().enumerate();
            eve.map(|(n, user)| (user.as_str(), place(&format!("e{n}.example.net"))))
        };
        let left = |taken: Vec<Place>| {
            let real = |at: &&Place| reals().any(|(_, real)| real == **at);
            taken.iter().filter(real).count()
        };
        let mut book = Book::default();
        assert_eq!(book.admit(reals()).len(), 10);
        // Six users who say they were there first, with three places each.
        assert_eq!(left(book.admit(eves().chain(reals()))), 10);
        // Nor once the network was gone, which every place failed for.
        for (_, place) in reals() {
            book.held(&place);
            book.failed(&place, 0);
        }
        assert_eq!(left(book.admit(eves().chain(reals()))), 10);

        // All there from the start: one of each user goes first.
        assert_eq!(left(Book::default().admit(eves().chain(reals()))), 10);

        // One that fails makes room.
        let mut book = Book::default();
        for (_, place) in book.admit(eves()).into_iter().map(|place| ((), place)) {
            book.failed(&place, 0);
        }
        assert_eq!(left(book.admit(eves().chain(reals()))), 10);
    }

    #[test]
    fn a_place_that_fails_is_asked_after_growing_pauses() {
        let (mut book, service) = (Book::default(), place("call.example.org"));
        let mut now = 1_000;
        for pause in PAUSES_MS.into_iter().chain([300_000, 300_000]) {
            assert_eq!(book.may_ask(&service, now), Ok(()));
            assert_eq!(book.failed(&service, now), now + pause);
            assert_eq!(book.may_ask(&service, now + pause - 1), Err(now + pause));
            now += pause;
        }
        // One that held for long begins anew.
        assert_eq!(book.dropped(&service, STEADY_MS, now), now);
        assert_eq!(book.may_ask(&service, now), Ok(()));
        assert_eq!(book.failed(&service, now), now + PAUSES_MS[1]);
        // The device was offline: the next try is not put off, the one after
        // it is.
        book.failed(&service, now);
        book.back(now + 1);
        assert_eq!(book.may_ask(&service, now + 1), Ok(()));
        assert_eq!(book.failed(&service, now + 1), now + 1 + PAUSES_MS[3]);
        // Nobody else waits for that.
        assert_eq!(book.may_ask(&place("other.example.org"), now + 2), Ok(()));
    }

    #[test]
    fn the_own_place_is_tried_again_soon() {
        let mut book = Book::default();
        assert_eq!(book.failed(&Place::Own, 0), 1_000);
        for _ in 0..50 {
            book.failed(&Place::Own, 0);
        }
        assert_eq!(book.failed(&Place::Own, 0), 10_000);
    }

    #[test]
    fn asks_are_limited_over_all_places() {
        let mut book = Book::default();
        let at = |n: usize| place(&format!("s{n}.example.org"));
        for n in 0..MOST_ASKED_AGAIN {
            assert_eq!(book.may_ask(&at(n), n as u64), Ok(()));
        }
        // Those that were asked have used up theirs; others still may.
        assert_eq!(book.may_ask(&at(0), 100), Err(ASKS_IN_MS));
        for n in MOST_ASKED_AGAIN..MOST_ASKS {
            assert_eq!(book.may_ask(&at(n), 100), Ok(()));
        }
        assert_eq!(book.may_ask(&at(MOST_ASKS), 100), Err(ASKS_IN_MS));
        assert_eq!(book.may_ask(&at(MOST_ASKS), ASKS_IN_MS), Ok(()));
        // One that was good is not among them, nor the own.
        book.held(&at(1));
        assert_eq!(book.may_ask(&at(1), 100), Ok(()));
        assert_eq!(book.may_ask(&Place::Own, 100), Ok(()));
    }

    /// The user is in a train: each time the network is back, all come back.
    #[test]
    fn a_full_call_may_come_back_every_minute() {
        let mut book = Book::default();
        for round in 0..20 {
            let now = round * 60_000;
            book.back(now);
            for n in 0..MOST_PLACES {
                let place = place(&format!("s{n}.example.org"));
                assert_eq!(book.may_ask(&place, now), Ok(()));
                book.dropped(&place, HELD_MS, now + HELD_MS);
            }
        }
    }

    #[test]
    fn one_that_holds_just_long_enough_is_asked_less_and_less() {
        let (mut book, place) = (Book::default(), place("call.example.org"));
        let mut now = 0;
        let mut waits = Vec::new();
        for _ in 0..5 {
            assert_eq!(book.may_ask(&place, now), Ok(()));
            now += HELD_MS;
            let again = book.dropped(&place, HELD_MS, now);
            waits.push(again - now);
            now = again;
        }
        assert_eq!(waits, [0, 15_000, 45_000, 135_000, 300_000]);
    }

    #[test]
    fn a_place_has_the_rank_of_whoever_names_it_first() {
        let users: Vec<String> = (0..20).map(|n| format!("@u{n}:example.org")).collect();
        let others = users.iter().enumerate();
        let others = others.map(|(n, user)| (user.as_str(), place(&format!("s{n}.example.org"))));
        let bob = || place("bob.example.net");
        // Named by Eve as her third, and by Bob as his only one.
        let eve =
            ["e0.example.net", "e1.example.net"].map(|name| ("@eve:example.net", place(name)));
        let named = [("@bob:example.net", bob())].into_iter().chain(others);
        let named = eve
            .into_iter()
            .chain([("@eve:example.net", bob())])
            .chain(named);
        assert!(Book::default().admit(named).contains(&bob()));
    }

    /// A service on this device that gives `answers` in turn, and what it was
    /// sent.
    async fn serving(answers: Vec<String>) -> (Service, mpsc::UnboundedReceiver<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        let (sent, got) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            for answer in answers {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut asked = Vec::new();
                let mut part = [0; 4096];
                // The body is the last of it, and ends the JSON object.
                while !asked.ends_with(b"}") {
                    let read = stream.read(&mut part).await.unwrap();
                    assert_ne!(read, 0);
                    asked.extend_from_slice(&part[..read]);
                }
                let _ = sent.send(String::from_utf8(asked).unwrap());
                let _ = stream.write_all(answer.as_bytes()).await;
            }
        });
        let own = Service::of(&address, std::slice::from_ref(&address)).unwrap();
        (own, got)
    }

    fn answer(status: &str, headers: &str, body: &str) -> String {
        format!(
            "HTTP/1.1 {status}\r\n{headers}content-length: {}\r\nconnection: close\r\n\r\n{body}",
            body.len()
        )
    }

    const ASKING: Asking<'_> = Asking {
        room_id: "!room:example.org",
        user_id: "@ada:example.org",
        device_id: "ADA",
        member_id: "@ada:example.org:ADA",
    };

    fn openid() -> Value {
        json!({ "access_token": "open", "token_type": "Bearer",
            "matrix_server_name": "example.org", "expires_in": 3600, "state": "allowed" })
    }

    const GOOD: &str = r#"{"url":"ws://127.0.0.1:7880","jwt":"a.b-_9.c"}"#;

    async fn ask_once(service: &Service) -> Result<Admission, NoToken> {
        ask(service, &ASKING, &openid(), None, &Newer::default()).await
    }

    #[tokio::test]
    async fn a_service_gets_the_openid_token_and_nothing_else_of_the_account() {
        let cookie = "set-cookie: a=b\r\n";
        let (service, mut got) = serving(vec![
            answer("404 Not Found", cookie, "{}"),
            answer("200 OK", cookie, GOOD),
            answer("200 OK", cookie, GOOD),
        ])
        .await;
        let newer = Newer::default();
        // A proxy that is not there: what goes to this device takes none.
        let proxy = || Some("http://127.0.0.1:9".to_owned());
        for _ in 0..2 {
            let asked = ask(&service, &ASKING, &openid(), proxy(), &newer).await;
            let admission = asked.unwrap();
            assert_eq!(admission.url, "ws://127.0.0.1:7880");
            assert_eq!(*admission.token, "a.b-_9.c");
            assert!(!admission.elsewhere);
        }
        let (older, newer) = (got.recv().await.unwrap(), got.recv().await.unwrap());
        assert!(older.starts_with("POST /sfu/get "));
        assert!(newer.starts_with("POST /get_token "));
        // The second time only the one that is there.
        let again = got.recv().await.unwrap();
        assert!(again.starts_with("POST /get_token "));
        for sent in [older, newer, again] {
            let (head, body) = sent.split_once("\r\n\r\n").unwrap();
            let head = head.to_ascii_lowercase();
            for never in ["cookie:", "authorization:", "referer:", "origin:"] {
                assert!(!head.contains(never), "{never}");
            }
            let body: Value = serde_json::from_str(body).unwrap();
            assert_eq!(body["openid_token"]["access_token"], "open");
            assert!(body["openid_token"].get("state").is_none());
        }
    }

    #[tokio::test]
    async fn no_redirect_is_followed() {
        let (elsewhere, mut reached) = serving(vec![answer("200 OK", "", GOOD)]).await;
        let to = format!("location: {}/sfu/get\r\n", elsewhere.address);
        let (service, _got) = serving(vec![answer("307 Temporary Redirect", &to, "")]).await;
        assert_eq!(ask_once(&service).await.unwrap_err(), NoToken::Status(307));
        assert!(reached.try_recv().is_err());
    }

    #[tokio::test]
    async fn an_answer_too_long_is_not_read() {
        let long = format!(
            r#"{{"url":"ws://127.0.0.1:7880","jwt":"{}"}}"#,
            "a".repeat(MOST_BYTES)
        );
        let (service, _got) = serving(vec![answer("200 OK", "", &long)]).await;
        assert_eq!(ask_once(&service).await.unwrap_err(), NoToken::Unreadable);
    }

    #[tokio::test]
    async fn a_token_that_is_none_is_not_handed_on() {
        for bad in ["token", "a.b", "a..c", "a.b.c\\nX-B: d", "a.b.c d"] {
            let body = format!(r#"{{"url":"ws://127.0.0.1:7880","jwt":"{bad}"}}"#);
            let (service, _got) = serving(vec![answer("200 OK", "", &body)]).await;
            assert_eq!(
                ask_once(&service).await.unwrap_err(),
                NoToken::Unreadable,
                "{bad}"
            );
        }
    }

    /// Two endpoints that take their time have no more of it than one.
    #[tokio::test]
    async fn a_service_has_its_time_once() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            for wait in [ASK_WAIT / 2, ASK_WAIT] {
                let (mut stream, _) = listener.accept().await.unwrap();
                let _ = stream.read(&mut [0; 4096]).await;
                tokio::time::sleep(wait).await;
                let missing = answer("404 Not Found", "", "{}");
                let _ = stream.write_all(missing.as_bytes()).await;
            }
        });
        let service = Service::of(&address, std::slice::from_ref(&address)).unwrap();
        let from = std::time::Instant::now();
        assert_eq!(ask_once(&service).await.unwrap_err(), NoToken::NoAnswer);
        assert!(from.elapsed() < ASK_WAIT + Duration::from_secs(2));
    }

    /// A name that resolves to this device, as somebody else's service.
    #[tokio::test]
    async fn a_name_that_leads_to_this_device_is_not_opened() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let service = Service {
            address: format!("https://localhost:{port}"),
            own: false,
        };
        assert!(ask_once(&service).await.is_err());
        let reached = timeout(listener.accept(), Duration::from_millis(300)).await;
        assert!(reached.is_err(), "the service was reached");
    }
}
