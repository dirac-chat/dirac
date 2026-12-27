//! The media servers of a call (feature `own-calls`): everybody publishes at
//! the place their membership names, so a call among people of several
//! homeservers takes one connection per place. This decides which there are;
//! it opens nothing itself, and is told what became of each.
//!
//! What may be asked, and how often, is `call_services::Book`'s to say.

use std::collections::{BTreeMap, BTreeSet};

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use serde_json::Value;
use url::Url;

use super::call_services::{Admission, Book, HELD_MS, Place};

/// How long a connection stays when nobody is at its place any more: who was
/// cut off comes back within that time, as a rule.
const LINGER_MS: u64 = 30_000;
/// How often everybody waiting is asked at once because the network is back.
const BACK_EVERY_MS: u64 = 60_000;
/// A connection, by the number the media side knows it by.
pub(crate) type ServerId = u32;

/// What is to be done, in order.
#[derive(Debug, PartialEq)]
pub(crate) enum Act {
    /// Ask for a token for this place; `answered` takes what comes of it.
    Ask(Place),
    /// Connect, and publish there if so.
    Connect {
        server: ServerId,
        url: String,
        token: Token,
        publish: bool,
        /// See [`Admission::elsewhere`].
        elsewhere: bool,
    },
    Close(ServerId),
    /// Whom the media of this connection may be from.
    Peers {
        server: ServerId,
        identities: Vec<Vec<String>>,
    },
}

/// A token, which no failure of a test or a log prints.
#[derive(PartialEq)]
pub(crate) struct Token(pub zeroize::Zeroizing<String>);

impl std::fmt::Debug for Token {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Token")
    }
}

enum State {
    Asking,
    /// To be asked when this time comes.
    Waiting(u64),
    At(ServerId),
}

struct Connection {
    /// The place whose token it was opened with.
    by: Place,
    to: To,
    /// Since when it is up; none while it is not.
    up: Option<u64>,
    /// What other places gave for the same, until it is up: whoever's token
    /// is refused does not speak for them.
    spare: Vec<(Place, Admission)>,
    told: Vec<Vec<String>>,
}

/// Somebody's place, and the names a media server may give them.
struct Peer {
    user: String,
    place: Place,
    names: Vec<String>,
}

/// A media server and the room there. Two places can lead to the same, which
/// would drop this device's first connection for its second.
#[derive(Debug, PartialEq)]
struct To {
    /// With its port in any case, and nothing of the path: one is one.
    server: Option<String>,
    /// As the token says; it is the server that checks it.
    room: Option<String>,
}

impl To {
    fn of(admission: &Admission) -> Self {
        let server = Url::parse(&admission.url).ok().and_then(|url| {
            let port = url.port_or_known_default()?;
            Some(format!("{}:{port}", url.host_str()?))
        });
        Self {
            server,
            room: said_by(&admission.token, "/video/room"),
        }
    }
}

pub(crate) struct Servers {
    /// What a media server may call this device.
    names: Vec<String>,
    book: Book,
    /// As last told.
    peers: Vec<Peer>,
    /// Who is at each place, by the names a media server may give them.
    there: BTreeMap<Place, Vec<Vec<String>>>,
    states: BTreeMap<Place, State>,
    /// Since when nobody is at a place that has a connection.
    empty: BTreeMap<Place, u64>,
    connections: BTreeMap<ServerId, Connection>,
    next: ServerId,
    /// The own connection was lost and is not back.
    cut: bool,
    /// When those waiting were, or will be, asked because it came back.
    back: Option<u64>,
}

impl Servers {
    pub(crate) fn new(names: Vec<String>) -> Self {
        Self {
            names,
            book: Book::default(),
            peers: Vec::new(),
            there: BTreeMap::from([(Place::Own, Vec::new())]),
            states: BTreeMap::new(),
            empty: BTreeMap::new(),
            connections: BTreeMap::new(),
            next: 1,
            cut: false,
            back: None,
        }
    }

    /// Takes in who is in the call: each user with their place and names,
    /// whoever is longest in it first.
    pub(crate) fn peers<'a>(
        &mut self,
        peers: impl IntoIterator<Item = (&'a str, Place, Vec<String>)>,
        now: u64,
    ) -> Vec<Act> {
        let peers = peers.into_iter().map(|(user, place, names)| Peer {
            user: user.to_owned(),
            place,
            names,
        });
        self.peers = peers.collect();
        self.admit(now);
        self.look(now)
    }

    /// Which places are used: also decided anew when one fails, which makes
    /// room for others.
    fn admit(&mut self, now: u64) {
        let named = self.peers.iter();
        let named = named.map(|peer| (peer.user.as_str(), peer.place.clone()));
        let admitted = self.book.admit(named);
        let mut there = BTreeMap::from([(Place::Own, Vec::new())]);
        there.extend(admitted.into_iter().map(|place| (place, Vec::new())));
        for peer in &self.peers {
            if let Some(at) = there.get_mut(&peer.place) {
                at.push(peer.names.clone());
            }
        }
        for place in self.states.keys() {
            if there.contains_key(place) {
                self.empty.remove(place);
            } else {
                self.empty.entry(place.clone()).or_insert(now);
            }
        }
        self.there = there;
    }

    /// What is due at `now`: also to be called when `next_look` says.
    pub(crate) fn look(&mut self, now: u64) -> Vec<Act> {
        let mut acts = Vec::new();
        let over: Vec<Place> = self
            .empty
            .iter()
            .filter(|(place, since)| {
                // One that has no connection goes at once.
                !matches!(self.states.get(*place), Some(State::At(_))) || **since + LINGER_MS <= now
            })
            .map(|(place, _)| place.clone())
            .collect();
        for place in over {
            self.empty.remove(&place);
            if let Some(State::At(server)) = self.states.remove(&place)
                && !self.used(server)
            {
                self.connections.remove(&server);
                acts.push(Act::Close(server));
            }
        }
        let places: Vec<Place> = self.there.keys().cloned().collect();
        for place in places {
            let due = match self.states.get(&place) {
                None => true,
                Some(State::Waiting(at)) => *at <= now,
                Some(State::Asking | State::At(_)) => false,
            };
            if due {
                let state = match self.book.may_ask(&place, now) {
                    Ok(()) => {
                        acts.push(Act::Ask(place.clone()));
                        State::Asking
                    }
                    Err(at) => State::Waiting(at),
                };
                self.states.insert(place, state);
            }
        }
        for (server, connection) in &self.connections {
            if connection.up.is_some_and(|since| since + HELD_MS <= now) {
                for (place, state) in &self.states {
                    if matches!(state, State::At(at) if at == server) {
                        self.book.held(place);
                    }
                }
            }
        }
        acts.extend(self.tell());
        acts
    }

    /// When to look again, if nothing happens before.
    pub(crate) fn next_look(&self, now: u64) -> Option<u64> {
        let waits = self.states.iter().filter_map(|(place, state)| match state {
            State::Waiting(at) if self.there.contains_key(place) => Some(*at),
            _ => None,
        });
        let lingers = self.empty.values().map(|since| since + LINGER_MS);
        let holds = self.connections.values().filter_map(|connection| {
            connection
                .up
                .map(|since| since + HELD_MS)
                .filter(|at| *at > now)
        });
        waits.chain(lingers).chain(holds).min()
    }

    /// What became of an `Ask`; none is a failure. So is somebody else's
    /// token that is for another than this device, or for no room it names.
    pub(crate) fn answered(
        &mut self,
        place: &Place,
        admission: Option<Admission>,
        now: u64,
    ) -> Vec<Act> {
        if !matches!(self.states.get(place), Some(State::Asking)) {
            return Vec::new();
        }
        let good = |admission: &Admission| {
            let says = |pointer| said_by(&admission.token, pointer);
            *place == Place::Own
                || (says("/sub").is_some_and(|name| self.names.contains(&name))
                    && says("/video/room").is_some())
        };
        let Some(admission) = admission.filter(good) else {
            let again = self.book.failed(place, now);
            self.states.insert(place.clone(), State::Waiting(again));
            self.admit(now);
            return self.look(now);
        };
        let mut acts = self.take(place, admission);
        acts.extend(self.tell());
        acts
    }

    /// Has `place` use what it was given: the connection there is, or its own.
    fn take(&mut self, place: &Place, admission: Admission) -> Vec<Act> {
        let to = To::of(&admission);
        let same = self
            .connections
            .iter()
            .find(|(_, connection)| connection.to == to)
            .map(|(server, _)| *server);
        if let Some(server) = same
            && *place != Place::Own
        {
            self.states.insert(place.clone(), State::At(server));
            if let Some(connection) = self.connections.get_mut(&server)
                && connection.up.is_none()
            {
                connection.spare.push((place.clone(), admission));
            }
            return Vec::new();
        }
        let server = self.next;
        self.next += 1;
        let mut acts = Vec::new();
        let mut spare = Vec::new();
        // The place this device publishes at has its own connection; one
        // that was opened for another place there goes, and its places come
        // along.
        if let Some(old) = same {
            if let Some(connection) = self.connections.remove(&old) {
                spare = connection.spare;
            }
            acts.push(Act::Close(old));
            for state in self.states.values_mut() {
                if matches!(state, State::At(at) if *at == old) {
                    *state = State::At(server);
                }
            }
        }
        self.states.insert(place.clone(), State::At(server));
        self.connections.insert(
            server,
            Connection {
                by: place.clone(),
                to,
                up: None,
                spare,
                told: Vec::new(),
            },
        );
        acts.push(Act::Connect {
            server,
            url: admission.url,
            token: Token(admission.token),
            publish: *place == Place::Own,
            elsewhere: admission.elsewhere,
        });
        acts
    }

    /// The connection is up, or up again after it was interrupted.
    pub(crate) fn connected(&mut self, server: ServerId, now: u64) -> Vec<Act> {
        let mut again = false;
        if let Some(connection) = self.connections.get_mut(&server) {
            again = connection.up.is_some();
            connection.up.get_or_insert(now);
            connection.spare.clear();
        }
        if (self.cut || again) && self.at_own(server) {
            self.cut = false;
            // The network is back, for the others too. Soon after the last
            // time, they wait a little.
            let at = match self.back {
                Some(last) if last >= now => last,
                Some(last) if last + BACK_EVERY_MS > now => last + BACK_EVERY_MS,
                _ => now,
            };
            self.back = Some(at);
            self.book.back(at);
            for state in self.states.values_mut() {
                if let State::Waiting(until) = state {
                    *until = at.min(*until);
                }
            }
            return self.look(now);
        }
        Vec::new()
    }

    /// The connection is gone and does not come back by itself.
    pub(crate) fn lost(&mut self, server: ServerId, now: u64) -> Vec<Act> {
        let Some(connection) = self.connections.remove(&server) else {
            return Vec::new();
        };
        self.cut |= self.at_own(server);
        let lasted = connection.up.map_or(0, |since| now.saturating_sub(since));
        for (place, state) in &mut self.states {
            if matches!(state, State::At(at) if *at == server) {
                let again = if lasted >= HELD_MS {
                    self.book.dropped(place, lasted, now)
                } else if *place == connection.by {
                    self.book.failed(place, now)
                } else {
                    // It may have been that place's token alone: each of the
                    // others is tried by its own.
                    now
                };
                *state = State::Waiting(again);
            }
        }
        let mut acts = Vec::new();
        for (place, admission) in connection.spare {
            if self.states.contains_key(&place) {
                acts.extend(self.take(&place, admission));
            }
        }
        self.admit(now);
        acts.extend(self.look(now));
        acts
    }

    fn at_own(&self, server: ServerId) -> bool {
        matches!(self.states.get(&Place::Own), Some(State::At(at)) if *at == server)
    }

    fn used(&self, server: ServerId) -> bool {
        let mut states = self.states.values();
        states.any(|state| matches!(state, State::At(at) if *at == server))
    }

    /// Whom each connection's media may be from, where that changed. Only
    /// those whose membership names that place: a media server is not
    /// believed about anyone else.
    fn tell(&mut self) -> Vec<Act> {
        let mut acts = Vec::new();
        for (server, connection) in &mut self.connections {
            let at = self.there.iter().filter(
                |(place, _)| matches!(self.states.get(*place), Some(State::At(at)) if at == server),
            );
            let names: BTreeSet<_> = at.flat_map(|(_, names)| names.iter().cloned()).collect();
            let names: Vec<_> = names.into_iter().collect();
            if names != connection.told {
                connection.told.clone_from(&names);
                acts.push(Act::Peers {
                    server: *server,
                    identities: names,
                });
            }
        }
        acts
    }
}

/// What a token says at `pointer` in its claims.
fn said_by(token: &str, pointer: &str) -> Option<String> {
    let part = URL_SAFE_NO_PAD.decode(token.split('.').nth(1)?).ok()?;
    let claims: Value = serde_json::from_slice(&part).ok()?;
    let said = claims.pointer(pointer)?.as_str()?;
    (!said.is_empty()).then(|| said.to_owned())
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use zeroize::Zeroizing;

    use super::{super::call_services::Home, *};

    fn place(name: &str) -> Place {
        let at = |name: &str| {
            json!({ "type": "livekit",
                "livekit_service_url": format!("https://{name}") })
        };
        let home = Home::new(&at("own.org"), "@x:own.org", &[at("own.org")]).unwrap();
        home.place(&at(name), "@x:example.org").unwrap()
    }

    fn admission(server: &str, room: &str) -> Option<Admission> {
        let claims = json!({ "video": { "room": room }, "sub": "me" });
        let claims = URL_SAFE_NO_PAD.encode(claims.to_string());
        Some(Admission {
            url: format!("wss://{server}"),
            token: Zeroizing::new(format!("head.{claims}.signature")),
            elsewhere: true,
        })
    }

    fn names(user: &str) -> Vec<String> {
        vec![format!("{user}:DEVICE")]
    }

    fn peer<'a>(user: &'a str, at: &str) -> (&'a str, Place, Vec<String>) {
        (user, place(at), names(user))
    }

    /// The server a list of acts connects to, and whether it publishes there.
    fn connects(acts: &[Act]) -> Vec<(ServerId, bool)> {
        acts.iter()
            .filter_map(|act| match act {
                Act::Connect {
                    server, publish, ..
                } => Some((*server, *publish)),
                _ => None,
            })
            .collect()
    }

    /// A call whose own connection is up.
    fn started() -> (Servers, ServerId) {
        let mut servers = Servers::new(vec!["me".to_owned()]);
        assert_eq!(servers.look(0), [Act::Ask(place("own.org"))]);
        let acts = servers.answered(&place("own.org"), admission("sfu.own.org", "r"), 0);
        let [(server, true)] = connects(&acts)[..] else {
            panic!("{acts:?}");
        };
        servers.connected(server, 0);
        (servers, server)
    }

    #[test]
    fn everybody_at_the_own_place_shares_its_connection() {
        let (mut servers, own) = started();
        let acts = servers.peers(
            [peer("@a:own.org", "own.org"), peer("@b:own.org", "own.org")],
            1,
        );
        assert_eq!(
            acts,
            [Act::Peers {
                server: own,
                identities: vec![names("@a:own.org"), names("@b:own.org")],
            }]
        );
        // Told once.
        assert_eq!(servers.look(2), []);
    }

    #[test]
    fn who_is_elsewhere_is_heard_from_there_and_only_from_there() {
        let (mut servers, own) = started();
        let there = [peer("@a:own.org", "own.org"), peer("@b:far.org", "far.org")];
        let acts = servers.peers(there, 1);
        assert!(acts.contains(&Act::Ask(place("far.org"))));
        let acts = servers.answered(&place("far.org"), admission("sfu.far.org", "r"), 2);
        let [(far, false)] = connects(&acts)[..] else {
            panic!("{acts:?}");
        };
        // The far server is not believed about @a, nor the own about @b.
        assert_eq!(
            acts.last(),
            Some(&Act::Peers {
                server: far,
                identities: vec![names("@b:far.org")],
            })
        );
        assert_eq!(servers.connections[&own].told, [names("@a:own.org")]);
    }

    #[test]
    fn two_services_of_one_media_server_take_one_connection() {
        let (mut servers, own) = started();
        servers.peers([peer("@b:far.org", "far.org")], 1);
        // The far homeserver's service leads to the own media server.
        let acts = servers.answered(&place("far.org"), admission("sfu.own.org", "r"), 2);
        assert_eq!(connects(&acts), []);
        assert_eq!(
            acts,
            [Act::Peers {
                server: own,
                identities: vec![names("@b:far.org")],
            }]
        );
        // Written another way it is the same.
        servers.peers([peer("@d:n.org", "n.org")], 3);
        let acts = servers.answered(&place("n.org"), admission("sfu.own.org:443/rtc", "r"), 3);
        assert_eq!(connects(&acts), []);
        // Another room there is another connection.
        servers.peers([peer("@c:off.org", "off.org")], 3);
        let acts = servers.answered(&place("off.org"), admission("sfu.own.org", "s"), 4);
        assert_eq!(connects(&acts).len(), 1);
    }

    #[test]
    fn the_own_place_takes_over_a_connection_opened_for_another() {
        let mut servers = Servers::new(vec!["me".to_owned()]);
        servers.look(0);
        servers.peers([peer("@b:far.org", "far.org")], 0);
        let acts = servers.answered(&place("far.org"), admission("sfu.own.org", "r"), 1);
        let [(first, false)] = connects(&acts)[..] else {
            panic!("{acts:?}");
        };
        let acts = servers.answered(&place("own.org"), admission("sfu.own.org", "r"), 2);
        assert_eq!(acts[0], Act::Close(first));
        let [(second, true)] = connects(&acts)[..] else {
            panic!("{acts:?}");
        };
        assert_eq!(servers.connections[&second].told, [names("@b:far.org")]);
    }

    #[test]
    fn a_place_nobody_is_at_is_left_after_a_while() {
        let (mut servers, own) = started();
        let far = || peer("@b:far.org", "far.org");
        servers.peers([far()], 1);
        let acts = servers.answered(&place("far.org"), admission("sfu.far.org", "r"), 2);
        let (server, _) = connects(&acts)[0];
        servers.connected(server, 2);
        // Gone and back: the connection is still there.
        servers.peers([], 10);
        assert_eq!(servers.next_look(HELD_MS + 2), Some(10 + LINGER_MS));
        assert!(!servers.look(11).contains(&Act::Close(server)));
        assert_eq!(connects(&servers.peers([far()], 20)), []);
        // Gone for good.
        servers.peers([], 30);
        assert_eq!(servers.look(30 + LINGER_MS), [Act::Close(server)]);
        // The own stays, with nobody there.
        assert!(servers.connections.contains_key(&own));
    }

    #[test]
    fn a_server_that_does_not_hold_is_asked_less_and_less() {
        let (mut servers, _) = started();
        servers.peers([peer("@b:far.org", "far.org")], 0);
        let mut now = 0;
        let mut waits = Vec::new();
        for _ in 0..4 {
            // It gives a token each time, and its media server fails.
            let acts = servers.answered(&place("far.org"), admission("sfu.far.org", "r"), now);
            let (server, _) = connects(&acts)[0];
            assert_eq!(servers.lost(server, now), []);
            let at = servers.next_look(HELD_MS + now).unwrap();
            waits.push(at - now);
            now = at;
            assert_eq!(servers.look(now), [Act::Ask(place("far.org"))]);
        }
        assert_eq!(waits, [5_000, 15_000, 45_000, 135_000]);
    }

    #[test]
    fn after_a_cut_everything_comes_back_at_once() {
        let (mut servers, own) = started();
        servers.peers([peer("@b:far.org", "far.org")], 0);
        let acts = servers.answered(&place("far.org"), admission("sfu.far.org", "r"), 0);
        let (far, _) = connects(&acts)[0];
        servers.connected(far, 0);
        // Both held for a minute, then the network goes.
        let mut now = 60_000;
        assert_eq!(servers.lost(far, now), [Act::Ask(place("far.org"))]);
        assert_eq!(servers.lost(own, now), [Act::Ask(place("own.org"))]);
        for _ in 0..3 {
            servers.answered(&place("far.org"), None, now);
            servers.answered(&place("own.org"), None, now);
            now += 400_000;
            servers.look(now);
        }
        servers.answered(&place("far.org"), None, now);
        let acts = servers.answered(&place("own.org"), admission("sfu.own.org", "r"), now);
        let (own, _) = connects(&acts)[0];
        // The far one would wait for minutes, but the network is back.
        assert_eq!(
            servers.connected(own, now + 1),
            [Act::Ask(place("far.org"))]
        );
    }

    /// Eve's service leads to Bob's media server with a token it refuses.
    #[test]
    fn a_token_that_is_refused_is_nobody_elses() {
        let (mut servers, _) = started();
        servers.peers(
            [
                peer("@eve:eve.org", "eve.org"),
                peer("@bob:bob.org", "bob.org"),
            ],
            0,
        );
        let bad = servers.answered(&place("eve.org"), admission("sfu.bob.org", "r"), 1);
        let (first, _) = connects(&bad)[0];
        let good = servers.answered(&place("bob.org"), admission("sfu.bob.org", "r"), 2);
        assert_eq!(connects(&good), []);
        // Bob's is tried at once, and Eve's place alone has failed.
        let acts = servers.lost(first, 3);
        let [(second, false)] = connects(&acts)[..] else {
            panic!("{acts:?}");
        };
        servers.connected(second, 4);
        assert_eq!(servers.connections[&second].told, [names("@bob:bob.org")]);
        assert_eq!(servers.look(5_002), []);
        assert_eq!(servers.look(5_003), [Act::Ask(place("eve.org"))]);
        // She leads there again: the connection that is up stays.
        let acts = servers.answered(&place("eve.org"), admission("sfu.bob.org", "r"), 5_004);
        assert_eq!(connects(&acts), []);
    }

    /// A connection with Eve's token is up, and she ends it at once.
    #[test]
    fn after_an_early_end_the_others_go_by_their_own_tokens() {
        let (mut servers, _) = started();
        servers.peers(
            [
                peer("@eve:eve.org", "eve.org"),
                peer("@bob:bob.org", "bob.org"),
            ],
            0,
        );
        let eve = servers.answered(&place("eve.org"), admission("sfu.bob.org", "r"), 1);
        let (first, _) = connects(&eve)[0];
        servers.connected(first, 2);
        servers.answered(&place("bob.org"), admission("sfu.bob.org", "r"), 3);
        assert_eq!(servers.lost(first, 1_000), [Act::Ask(place("bob.org"))]);
        let bob = servers.answered(&place("bob.org"), admission("sfu.bob.org", "r"), 1_001);
        assert_eq!(connects(&bob).len(), 1);
    }

    #[test]
    fn each_token_goes_to_its_own_room() {
        let (mut servers, _) = started();
        let there =
            ["eve", "bob", "carol"].map(|name| (format!("@{name}:x.org"), format!("{name}.org")));
        servers.peers(there.iter().map(|(user, at)| peer(user, at)), 0);
        let eve = servers.answered(&place("eve.org"), admission("sfu.bob.org", "r"), 1);
        let (first, _) = connects(&eve)[0];
        servers.answered(&place("bob.org"), admission("sfu.bob.org", "r"), 2);
        let carol = servers.answered(&place("carol.org"), admission("sfu.bob.org", "s"), 3);
        let (hers, _) = connects(&carol)[0];
        let (bobs, _) = connects(&servers.lost(first, 4))[0];
        assert_eq!(servers.connections[&bobs].told, [names("@bob:x.org")]);
        assert_eq!(servers.connections[&hers].told, [names("@carol:x.org")]);
    }

    #[test]
    fn somebody_elses_token_is_none() {
        let token = |claims: Value| {
            let claims = URL_SAFE_NO_PAD.encode(claims.to_string());
            Some(Admission {
                url: "wss://sfu.eve.org".to_owned(),
                token: Zeroizing::new(format!("head.{claims}.signature")),
                elsewhere: true,
            })
        };
        for claims in [
            json!({ "sub": "@eve:eve.org:EVE", "video": { "room": "r" } }),
            json!({ "video": { "room": "r" } }),
            json!({ "sub": "me", "video": {} }),
            json!({ "sub": "me", "video": { "room": "" } }),
            json!("me"),
        ] {
            let (mut servers, _) = started();
            servers.peers([peer("@eve:eve.org", "eve.org")], 0);
            assert_eq!(
                servers.answered(&place("eve.org"), token(claims.clone()), 1),
                [],
                "{claims}"
            );
            assert_eq!(servers.look(5_001), [Act::Ask(place("eve.org"))]);
        }
    }

    /// In a train: the own connection comes and goes, the others stay away.
    #[test]
    fn the_network_that_comes_back_often_asks_once_a_minute() {
        let (mut servers, own) = started();
        servers.peers([peer("@b:far.org", "far.org")], 0);
        let acts = servers.answered(&place("far.org"), admission("sfu.far.org", "r"), 0);
        let (far, _) = connects(&acts)[0];
        servers.connected(far, 0);
        let mut acts = servers.lost(far, 60_000);
        let mut asks = 0;
        for now in (60_000..660_000).step_by(1_000) {
            for act in std::mem::take(&mut acts) {
                assert_eq!(act, Act::Ask(place("far.org")));
                asks += 1;
                acts.extend(servers.answered(&place("far.org"), None, now));
            }
            if now % 10_000 == 0 {
                acts.extend(servers.connected(own, now));
            }
            acts.extend(servers.look(now));
        }
        assert!((10..=20).contains(&asks), "{asks}");
    }

    #[test]
    fn a_place_that_fails_makes_room() {
        let (mut servers, _) = started();
        let users: Vec<String> = (0..17).map(|n| format!("@u{n}:x.org")).collect();
        let peers = users.iter().enumerate();
        let mut acts = servers.peers(peers.map(|(n, user)| peer(user, &format!("s{n}.org"))), 0);
        // All fail but the last, and nothing else happens in the room.
        let last = place("s16.org");
        for now in 1..100 {
            let mut next = Vec::new();
            for act in acts {
                let Act::Ask(at) = act else { continue };
                if at == last {
                    return;
                }
                next.extend(servers.answered(&at, None, now));
            }
            acts = next;
        }
        panic!("the last was never asked");
    }

    #[test]
    fn after_a_short_cut_the_others_are_asked_at_once() {
        let (mut servers, own) = started();
        servers.peers([peer("@b:far.org", "far.org")], 0);
        let acts = servers.answered(&place("far.org"), admission("sfu.far.org", "r"), 0);
        let (far, _) = connects(&acts)[0];
        servers.connected(far, 0);
        // The far one gives up, the own one holds on until the network is back.
        assert_eq!(servers.lost(far, 60_000), [Act::Ask(place("far.org"))]);
        assert_eq!(servers.answered(&place("far.org"), None, 61_000), []);
        assert_eq!(servers.look(62_000), []);
        assert_eq!(servers.connected(own, 63_000), [Act::Ask(place("far.org"))]);
    }

    #[test]
    fn a_late_answer_for_somebody_who_left_opens_nothing() {
        let (mut servers, _) = started();
        servers.peers([peer("@b:far.org", "far.org")], 0);
        servers.peers([], 1);
        assert_eq!(
            servers.answered(&place("far.org"), admission("sfu.far.org", "r"), 2),
            []
        );
    }
}
