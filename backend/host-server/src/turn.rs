//! The TURN relay that carries a call's media when calls go through the
//! server ([`Calls::Relay`](crate::config::Calls::Relay)): a browser sends
//! its media to this server only (the frame allows it no other way), and
//! the server sends it on to the call's server (the SFU) from an address of
//! its own, so that the SFU never sees the browser's.
//!
//! Each browser gets a user name and password from the page that starts a
//! call ([`Turn::credentials`]): the user name is when they stop being
//! good and which session they are for, the password a keyed hash of it with
//! a key the process makes when it starts, so that nothing is stored and a
//! restart ends them all. Only a signed-in browser is handed them, and
//! signing out ends them and its relays ([`Turn::sign_out`]). The relay
//! sends to public addresses only, unless
//! [`Config::relay_private`](crate::Config::relay_private) is set, and
//! passes on nothing from any other.

use std::{
    any::Any,
    collections::{HashMap, HashSet},
    net::{IpAddr, Ipv4Addr, SocketAddr},
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use async_trait::async_trait;
use base64::Engine;
use sha2::{Digest, Sha256};
use tokio::net::UdpSocket;
use turn::{
    auth::{AuthHandler, generate_auth_key},
    relay::RelayAddressGenerator,
    server::{
        Server,
        config::{ConnConfig, ServerConfig},
    },
};
use util::Conn;

use crate::{
    auth::{Auth, counted_as},
    config::{canonical, public},
};

/// The realm the relay names.
const REALM: &str = "dirac";

/// How long a browser's user name and password stay good. A call needs
/// them as long as it lasts, for each refresh of its relay.
const VALID_FOR: Duration = Duration::from_secs(24 * 60 * 60);

/// How many answers a second one public address gets to what it asks before
/// it gave a password: a browser needs a few for each call it joins.
const OPEN_ANSWERS: u32 = 50;

pub struct Turn {
    server: Server,
    key: Arc<[u8; 32]>,
    signed_out: SignedOut,
    /// The port browsers reach the relay at.
    pub port: u16,
}

impl Turn {
    /// Starts the relay on `listen`. `relay_ip` is the address it names for
    /// itself to the call's server: by default that of the interface the
    /// default route leaves by, looked up for each call.
    pub async fn start(
        listen: SocketAddr,
        relay_ip: Option<IpAddr>,
        allow_private: bool,
    ) -> Result<Self, String> {
        let socket = UdpSocket::bind(listen).await.map_err(|e| {
            format!(
                "the call relay could not listen on UDP {listen}: {e}. Free that port or name \
                     another with DIRAC_SERVER_TURN_LISTEN; or set DIRAC_SERVER_CALLS=direct (the \
                     call's server then sees each device's address) or off"
            )
        })?;
        let port = socket
            .local_addr()
            .map_err(|e| format!("the call relay has no address: {e}"))?
            .port();
        let mut key = [0u8; 32];
        getrandom::fill(&mut key).map_err(|e| format!("no randomness for the call relay: {e}"))?;
        let key = Arc::new(key);
        let signed_out = SignedOut::default();
        let server = Server::new(ServerConfig {
            conn_configs: vec![ConnConfig {
                conn: Arc::new(Front {
                    socket,
                    answers: Mutex::new((Instant::now(), HashMap::new())),
                }),
                relay_addr_generator: Box::new(Relays {
                    relay_ip,
                    allow_private,
                }),
            }],
            realm: REALM.to_owned(),
            auth_handler: Arc::new(Passwords {
                key: key.clone(),
                signed_out: signed_out.clone(),
            }),
            channel_bind_timeout: Duration::ZERO,
            alloc_close_notify: None,
        })
        .await
        .map_err(|e| format!("the call relay did not start: {e}"))?;
        Ok(Self {
            server,
            key,
            signed_out,
            port,
        })
    }

    /// A user name and password for the browser of `session` (its cookie
    /// value), good for a day.
    pub fn credentials(&self, session: &str) -> (String, String) {
        let until = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .saturating_add(VALID_FOR)
            .as_secs();
        let username = format!("{until}:{}", name_of(session));
        let password = password(&self.key, &username);
        (username, password)
    }

    /// Ends the user names given to `session` and the relays they opened.
    pub async fn sign_out(&self, session: &str) {
        let name = name_of(session);
        {
            let mut signed_out = self.signed_out.lock().unwrap();
            signed_out.retain(|_, at| at.elapsed() < VALID_FOR);
            signed_out.insert(name.clone(), Instant::now());
        }
        let Ok(open) = self.server.get_allocations_info(None).await else {
            return;
        };
        let theirs: HashSet<String> = open
            .into_values()
            .map(|relay| relay.username)
            .filter(|username| session_in(username) == Some(name.as_str()))
            .collect();
        for username in theirs {
            let _ = self.server.delete_allocations_by_username(username).await;
        }
    }

    pub async fn close(&self) {
        let _ = self.server.close().await;
    }
}

/// The names of the sessions signed out within [`VALID_FOR`], and when.
type SignedOut = Arc<Mutex<HashMap<String, Instant>>>;

/// What a session is called in its user names, which travel in the clear.
fn name_of(session: &str) -> String {
    let mut name = Auth::session_key(&Auth::session_key(session));
    name.truncate(16);
    name
}

/// The name of the session a user name is for.
fn session_in(username: &str) -> Option<&str> {
    username.split_once(':').map(|(_, session)| session)
}

/// HMAC-SHA-256 of `message` under `key`, in base64.
fn password(key: &[u8; 32], message: &str) -> String {
    const BLOCK: usize = 64;
    let mut inner = Sha256::new();
    let mut outer = Sha256::new();
    let mut ipad = [0x36u8; BLOCK];
    let mut opad = [0x5cu8; BLOCK];
    for (at, byte) in key.iter().enumerate() {
        ipad[at] ^= byte;
        opad[at] ^= byte;
    }
    inner.update(ipad);
    inner.update(message.as_bytes());
    outer.update(opad);
    outer.update(inner.finalize());
    base64::engine::general_purpose::STANDARD.encode(outer.finalize())
}

/// Checks a browser's user name and password.
struct Passwords {
    key: Arc<[u8; 32]>,
    signed_out: SignedOut,
}

impl AuthHandler for Passwords {
    fn auth_handle(
        &self,
        username: &str,
        realm: &str,
        _from: SocketAddr,
    ) -> Result<Vec<u8>, turn::Error> {
        let (until, session) = username.split_once(':').ok_or(turn::Error::ErrNoSuchUser)?;
        let until: u64 = until.parse().map_err(|_| turn::Error::ErrNoSuchUser)?;
        if self.signed_out.lock().unwrap().contains_key(session) {
            return Err(turn::Error::ErrNoSuchUser);
        }
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        if until < now || until > now + VALID_FOR.as_secs() + 60 {
            return Err(turn::Error::ErrNoSuchUser);
        }
        Ok(generate_auth_key(
            username,
            realm,
            &password(&self.key, username),
        ))
    }
}

/// The socket browsers reach the relay at. What it answers without a
/// password (a refusal, the address a browser has) it sends to one public
/// address only so often ([`OPEN_ANSWERS`]); what a browser with a relay
/// gets passes as it is.
struct Front {
    socket: UdpSocket,
    /// How many of those answers each address got since the moment beside.
    answers: Mutex<(Instant, HashMap<IpAddr, u32>)>,
}

impl Front {
    /// Whether `packet` is an answer that needs no password: a refusal, or
    /// the answer to a binding request.
    fn open_answer(packet: &[u8]) -> bool {
        const REFUSAL: u16 = 0x0110;
        const BINDING: u16 = 0x0101;
        let [high, low, ..] = *packet else {
            return false;
        };
        let kind = u16::from_be_bytes([high, low]);
        high & 0xc0 == 0 && (kind & REFUSAL == REFUSAL || kind == BINDING)
    }

    /// Whether `to` may get one more of those answers at `now`.
    fn may_answer(&self, to: IpAddr, now: Instant) -> bool {
        let to = canonical(to);
        if !public(to) {
            return true;
        }
        let mut answers = self.answers.lock().unwrap();
        if now.duration_since(answers.0) >= Duration::from_secs(1) {
            *answers = (now, HashMap::new());
        }
        let count = answers.1.entry(counted_as(to)).or_insert(0);
        *count += 1;
        *count <= OPEN_ANSWERS
    }
}

#[async_trait]
impl Conn for Front {
    async fn connect(&self, addr: SocketAddr) -> Result<(), util::Error> {
        Ok(self.socket.connect(addr).await?)
    }

    async fn recv(&self, buf: &mut [u8]) -> Result<usize, util::Error> {
        Ok(self.socket.recv(buf).await?)
    }

    async fn recv_from(&self, buf: &mut [u8]) -> Result<(usize, SocketAddr), util::Error> {
        Ok(self.socket.recv_from(buf).await?)
    }

    async fn send(&self, buf: &[u8]) -> Result<usize, util::Error> {
        Ok(self.socket.send(buf).await?)
    }

    async fn send_to(&self, buf: &[u8], target: SocketAddr) -> Result<usize, util::Error> {
        if Self::open_answer(buf) && !self.may_answer(target.ip(), Instant::now()) {
            // Dropped, as the network would drop it.
            return Ok(buf.len());
        }
        Ok(self.socket.send_to(buf, target).await?)
    }

    fn local_addr(&self) -> Result<SocketAddr, util::Error> {
        Ok(self.socket.local_addr()?)
    }

    fn remote_addr(&self) -> Option<SocketAddr> {
        None
    }

    async fn close(&self) -> Result<(), util::Error> {
        Ok(())
    }

    fn as_any(&self) -> &(dyn Any + Send + Sync) {
        self
    }
}

/// Makes each call's relay: a UDP socket of the server's own, IPv4.
struct Relays {
    relay_ip: Option<IpAddr>,
    allow_private: bool,
}

/// The address of the interface the default route leaves by. No packet is
/// sent: connecting a UDP socket only picks the route.
fn outbound_ip() -> std::io::Result<IpAddr> {
    let probe = std::net::UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0))?;
    probe.connect((Ipv4Addr::new(192, 0, 2, 1), 9))?;
    Ok(probe.local_addr()?.ip())
}

#[async_trait]
impl RelayAddressGenerator for Relays {
    fn validate(&self) -> Result<(), turn::Error> {
        Ok(())
    }

    fn supports_family(&self, use_ipv4: bool) -> bool {
        use_ipv4
    }

    async fn allocate_conn(
        &self,
        use_ipv4: bool,
        _requested_port: u16,
    ) -> Result<(Arc<dyn Conn + Send + Sync>, SocketAddr), turn::Error> {
        if !use_ipv4 {
            return Err(turn::Error::ErrInvalidRequestedFamilyValue);
        }
        let ip = match self.relay_ip {
            Some(ip) => ip,
            None => outbound_ip()?,
        };
        let socket = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).await?;
        let mut address = socket.local_addr()?;
        address.set_ip(ip);
        Ok((
            Arc::new(Guarded {
                socket,
                allow_private: self.allow_private,
            }),
            address,
        ))
    }
}

/// A call's relay socket, which sends to and hears from the addresses the
/// relay may reach only.
struct Guarded {
    socket: UdpSocket,
    allow_private: bool,
}

impl Guarded {
    fn reachable(&self, peer: SocketAddr) -> bool {
        self.allow_private || public(peer.ip())
    }
}

#[async_trait]
impl Conn for Guarded {
    async fn connect(&self, _addr: SocketAddr) -> Result<(), util::Error> {
        Err(util::Error::Other("a relay is not connected".to_owned()))
    }

    async fn recv(&self, _buf: &mut [u8]) -> Result<usize, util::Error> {
        Err(util::Error::Other("a relay is not connected".to_owned()))
    }

    async fn recv_from(&self, buf: &mut [u8]) -> Result<(usize, SocketAddr), util::Error> {
        loop {
            let (size, from) = self.socket.recv_from(buf).await?;
            if self.reachable(from) {
                return Ok((size, from));
            }
        }
    }

    async fn send(&self, _buf: &[u8]) -> Result<usize, util::Error> {
        Err(util::Error::Other("a relay is not connected".to_owned()))
    }

    async fn send_to(&self, buf: &[u8], target: SocketAddr) -> Result<usize, util::Error> {
        if !self.reachable(target) {
            // Dropped, as the network would drop it.
            return Ok(buf.len());
        }
        Ok(self.socket.send_to(buf, target).await?)
    }

    fn local_addr(&self) -> Result<SocketAddr, util::Error> {
        Ok(self.socket.local_addr()?)
    }

    fn remote_addr(&self) -> Option<SocketAddr> {
        None
    }

    async fn close(&self) -> Result<(), util::Error> {
        Ok(())
    }

    fn as_any(&self) -> &(dyn Any + Send + Sync) {
        self
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_password_is_hmac_sha256() {
        // RFC 4231, test case 2, with the key padded to 32 bytes by zeros
        // as HMAC pads it: the same as the key "Jefe".
        let mut key = [0u8; 32];
        key[..4].copy_from_slice(b"Jefe");
        let expected = "W9zBRr9gdU5qBCQmCJV1x1oAPwidJzmDnexYuWTsOEM=";
        assert_eq!(password(&key, "what do ya want for nothing?"), expected);
    }

    #[tokio::test]
    async fn one_address_gets_so_many_answers_without_a_password() {
        let front = Front {
            socket: UdpSocket::bind("127.0.0.1:0").await.unwrap(),
            answers: Mutex::new((Instant::now(), HashMap::new())),
        };
        let ip = |text: &str| text.parse::<IpAddr>().unwrap();
        let now = Instant::now();
        for _ in 0..OPEN_ANSWERS {
            assert!(front.may_answer(ip("93.184.215.14"), now));
            assert!(front.may_answer(ip("2606:4700::1"), now));
        }
        assert!(!front.may_answer(ip("93.184.215.14"), now));
        assert!(!front.may_answer(ip("::ffff:93.184.215.14"), now));
        assert!(!front.may_answer(ip("2606:4700::2"), now));
        assert!(front.may_answer(ip("93.184.215.15"), now));
        // A second later, and at home, where a proxy may stand for many.
        assert!(front.may_answer(ip("93.184.215.14"), now + Duration::from_secs(1)));
        for _ in 0..OPEN_ANSWERS * 2 {
            assert!(front.may_answer(ip("172.18.0.1"), now));
        }
        // A refusal and a binding's answer, but not a relay given, nor what
        // comes for a call.
        assert!(Front::open_answer(&[0x01, 0x13, 0, 0]));
        assert!(Front::open_answer(&[0x01, 0x01, 0, 0]));
        assert!(!Front::open_answer(&[0x01, 0x03, 0, 0]));
        assert!(!Front::open_answer(&[0x00, 0x17, 0, 0]));
        assert!(!Front::open_answer(&[0x41, 0x10, 0, 0]));
    }

    #[tokio::test]
    async fn only_fresh_names_and_their_passwords_pass() {
        let turn = Turn::start("127.0.0.1:0".parse().unwrap(), None, false)
            .await
            .unwrap();
        let (username, secret) = turn.credentials("a");
        let handler = Passwords {
            key: turn.key.clone(),
            signed_out: turn.signed_out.clone(),
        };
        let from: SocketAddr = "127.0.0.1:5000".parse().unwrap();
        assert_eq!(
            handler.auth_handle(&username, REALM, from).unwrap(),
            generate_auth_key(&username, REALM, &secret)
        );
        for other in [
            "1:a",
            "someone",
            "someone:a",
            "99999999999:a",
            username.split(':').next().unwrap(),
        ] {
            assert!(handler.auth_handle(other, REALM, from).is_err(), "{other}");
        }
        turn.close().await;
    }

    /// A client of the relay, as a browser is one.
    async fn browser(turn: &Turn, session: &str) -> turn::client::Client {
        let (username, password) = turn.credentials(session);
        let client = turn::client::Client::new(turn::client::ClientConfig {
            stun_serv_addr: String::new(),
            turn_serv_addr: format!("127.0.0.1:{}", turn.port),
            username,
            password,
            realm: REALM.to_owned(),
            software: String::new(),
            rto_in_ms: 0,
            conn: Arc::new(UdpSocket::bind("127.0.0.1:0").await.unwrap()),
            vnet: None,
        })
        .await
        .unwrap();
        client.listen().await.unwrap();
        client
    }

    #[tokio::test]
    async fn signing_out_ends_the_relays_of_that_browser_alone() {
        let turn = Turn::start(
            "127.0.0.1:0".parse().unwrap(),
            Some(IpAddr::V4(Ipv4Addr::LOCALHOST)),
            true,
        )
        .await
        .unwrap();
        let (one, other) = (browser(&turn, "one").await, browser(&turn, "other").await);
        let given = turn.credentials("one").0;
        let _relays = (
            one.allocate().await.unwrap(),
            other.allocate().await.unwrap(),
        );
        assert_eq!(
            turn.server.get_allocations_info(None).await.unwrap().len(),
            2
        );
        turn.sign_out("one").await;
        let left = turn.server.get_allocations_info(None).await.unwrap();
        let left: Vec<_> = left.values().map(|relay| relay.username.clone()).collect();
        assert_eq!(left.len(), 1);
        assert_eq!(session_in(&left[0]), Some(name_of("other").as_str()));
        // Nor does a user name it still has open another.
        let handler = Passwords {
            key: turn.key.clone(),
            signed_out: turn.signed_out.clone(),
        };
        let from: SocketAddr = "127.0.0.1:5000".parse().unwrap();
        assert!(handler.auth_handle(&given, REALM, from).is_err());
        assert!(handler.auth_handle(&left[0], REALM, from).is_ok());
        turn.close().await;
    }

    /// A STUN header alone, asking for a relay without a user name.
    fn bare_request(n: u64) -> Vec<u8> {
        let mut header = vec![0, 3, 0, 0, 0x21, 0x12, 0xa4, 0x42, 0, 0, 0, 0];
        header.extend_from_slice(&n.to_be_bytes());
        header
    }

    /// The relay answers the 20,000th request for a nonce as fast as the
    /// first ones: it keeps nothing of any.
    #[tokio::test]
    async fn every_nonce_costs_the_same() {
        let turn = Turn::start("127.0.0.1:0".parse().unwrap(), None, false)
            .await
            .unwrap();
        let socket = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        socket.connect(("127.0.0.1", turn.port)).await.unwrap();
        let mut buf = [0u8; 1500];
        let mut took = Vec::new();
        for thousand in 0..20u64 {
            let start = Instant::now();
            for n in 0..1000 {
                socket
                    .send(&bare_request(thousand * 1000 + n))
                    .await
                    .unwrap();
                tokio::time::timeout(Duration::from_secs(10), socket.recv(&mut buf))
                    .await
                    .expect("the relay answers")
                    .unwrap();
            }
            took.push(start.elapsed());
        }
        let (first, last) = (took[..4].iter().min(), took[16..].iter().min());
        assert!(last < first.map(|first| *first * 4).as_ref(), "{took:?}");
        turn.close().await;
    }

    /// What the relay itself adds to a packet's round trip: the same echo
    /// peer on this machine, reached directly and through the relay, 2000
    /// round trips of a 1200-byte packet each (a video packet's size).
    #[tokio::test]
    #[ignore = "a measurement: cargo test -p dirac-host-server relay_forwarding_cost -- --ignored --nocapture"]
    async fn relay_forwarding_cost() {
        let turn = Turn::start(
            "127.0.0.1:0".parse().unwrap(),
            Some(IpAddr::V4(Ipv4Addr::LOCALHOST)),
            true,
        )
        .await
        .unwrap();
        let echo = Arc::new(UdpSocket::bind("127.0.0.1:0").await.unwrap());
        let peer = echo.local_addr().unwrap();
        let answering = echo.clone();
        tokio::spawn(async move {
            let mut buf = [0u8; 1500];
            while let Ok((size, from)) = answering.recv_from(&mut buf).await {
                let _ = answering.send_to(&buf[..size], from).await;
            }
        });
        let (username, password) = turn.credentials("a");
        let client = turn::client::Client::new(turn::client::ClientConfig {
            stun_serv_addr: String::new(),
            turn_serv_addr: format!("127.0.0.1:{}", turn.port),
            username,
            password,
            realm: REALM.to_owned(),
            software: String::new(),
            rto_in_ms: 0,
            conn: Arc::new(UdpSocket::bind("127.0.0.1:0").await.unwrap()),
            vnet: None,
        })
        .await
        .unwrap();
        client.listen().await.unwrap();
        let relayed = client.allocate().await.unwrap();
        let direct = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let packet = [7u8; 1200];
        let mut buf = [0u8; 1500];
        let mut through_relay = Vec::new();
        let mut directly = Vec::new();
        // Each in turn, so that both see the machine as it is; the first
        // 200 warm up (the relay's permission and channel for the peer).
        for round in 0..2200 {
            let start = Instant::now();
            relayed.send_to(&packet, peer).await.unwrap();
            relayed.recv_from(&mut buf).await.unwrap();
            let relay_time = start.elapsed();
            let start = Instant::now();
            direct.send_to(&packet, peer).await.unwrap();
            direct.recv_from(&mut buf).await.unwrap();
            let direct_time = start.elapsed();
            if round >= 200 {
                through_relay.push(relay_time.as_micros());
                directly.push(direct_time.as_micros());
            }
        }
        let quantiles = |times: &mut Vec<u128>| {
            times.sort_unstable();
            let at = |q: f64| times[((times.len() - 1) as f64 * q) as usize];
            (at(0.5), at(0.9), at(0.99))
        };
        let (d50, d90, d99) = quantiles(&mut directly);
        let (r50, r90, r99) = quantiles(&mut through_relay);
        println!("round trip, microseconds: p50 p90 p99");
        println!("directly:          {d50} {d90} {d99}");
        println!("through the relay: {r50} {r90} {r99}");
        println!(
            "the relay adds:    {} {} {}",
            r50.saturating_sub(d50),
            r90.saturating_sub(d90),
            r99.saturating_sub(d99)
        );
        client.close().await.unwrap();
        turn.close().await;
    }

    #[tokio::test]
    async fn a_relay_reaches_no_private_address_unless_allowed() {
        let peer = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let to = peer.local_addr().unwrap();
        for allow_private in [false, true] {
            let relay = Guarded {
                socket: UdpSocket::bind("127.0.0.1:0").await.unwrap(),
                allow_private,
            };
            relay.send_to(b"hello", to).await.unwrap();
            let mut buf = [0u8; 8];
            let heard =
                tokio::time::timeout(Duration::from_millis(300), peer.recv_from(&mut buf)).await;
            assert_eq!(heard.is_ok(), allow_private);
        }
    }
}
