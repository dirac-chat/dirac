//! What the server is told at start, from its environment.

use std::{
    net::{IpAddr, SocketAddr},
    path::PathBuf,
};

/// Whether an address is on the public internet, one an IPv6 address
/// carries included.
pub use dirac_core::is_public_address as public;

/// The server's settings. Every one has an environment variable (see
/// [`Config::from_env`]) and a default fit for a container.
#[derive(Clone, Debug)]
pub struct Config {
    /// Where it listens, plain HTTP.
    pub listen: SocketAddr,
    /// Where the backend keeps the account registry and every account's
    /// stores, and the server its sessions and staged files.
    pub data_dir: PathBuf,
    /// The built web client (`web/dist`).
    pub web_dir: PathBuf,
    /// The file holding the sign-in secret, made at first start.
    pub secret_file: PathBuf,
    /// The origin browsers reach the server at, such as
    /// `https://dirac.example.org`. Without it, the origin a request names
    /// in its `Host` header, over the scheme it came by.
    pub origin: Option<String>,
    /// Peers whose `X-Forwarded-Proto` and `X-Forwarded-For` are believed:
    /// the reverse proxy in front.
    pub trusted_proxies: Vec<Net>,
    /// Serves browsers that reach it over plain HTTP from another machine.
    /// Off: such a request is refused, since it carries the secret and the
    /// session in the clear.
    pub allow_http: bool,
    /// The name new devices get when a login does not give one.
    pub device_name: String,
    /// The proxy every request to a homeserver goes through.
    pub proxy: Option<String>,
    /// The file holding the store key, which the stores, the search indexes
    /// and the saved sessions are encrypted with (`store_key`). Kept apart
    /// from the data folder, so that a copy of the data alone reads nothing.
    /// Without it, nothing is encrypted.
    pub store_key_file: Option<PathBuf>,
    /// What calls may do in a browser of this server.
    pub calls: Calls,
    /// Where the server listens for TURN (UDP), the relay that carries a
    /// call's media between browsers and the call's server when calls are
    /// [`Calls::Relay`].
    pub turn_listen: SocketAddr,
    /// The host browsers reach TURN at. Without it, the host the page
    /// came from.
    pub turn_host: Option<String>,
    /// The address the relay names for itself to the call's server: by
    /// default, that of the interface the machine's default route leaves
    /// by. It carries nothing of a browser's.
    pub turn_relay_ip: Option<IpAddr>,
    /// Lets the relays reach call services, call servers and peers on
    /// loopback and private addresses, such as a call service on your own
    /// network. Off: only public addresses, so that a page cannot make the
    /// server reach into the network it runs in.
    pub relay_private: bool,
}

/// What calls do in a browser of this server. A call runs in the browser,
/// in Element Call, whose requests (to the call service, the homeserver
/// and the call's server, the SFU) and signaling always go through this
/// server; its media is what the modes differ in.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Calls {
    /// No calls, by the owner's explicit choice.
    Off,
    /// By the owner's explicit choice: a call's media goes from the browser
    /// to the SFU directly, as on any web client, so the SFU sees the
    /// device's address. The call view says so.
    Direct,
    /// The default: calls go through this server, Element Call's requests
    /// and its signaling through the server's relay route, and its media
    /// through the server's TURN relay, so that the call service and the SFU
    /// see the server's address only. Browsers must reach the relay's UDP
    /// port; a call that cannot fails and says why, never falling back to
    /// [`Calls::Direct`].
    Relay,
}

impl Calls {
    /// The name the setting and the page give it.
    pub fn name(self) -> &'static str {
        match self {
            Calls::Off => "off",
            Calls::Direct => "direct",
            Calls::Relay => "relay",
        }
    }

    fn parse(value: Option<String>) -> Result<Self, String> {
        match value.as_deref().map(str::trim) {
            None | Some("relay") => Ok(Calls::Relay),
            Some("direct") => Ok(Calls::Direct),
            Some("off") => Ok(Calls::Off),
            Some(other) => Err(format!(
                "DIRAC_SERVER_CALLS is direct, relay or off, not {other}"
            )),
        }
    }
}

/// An address or a range of addresses.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Net {
    /// Loopback, and the private ranges of IPv4 and IPv6 (RFC 1918, RFC 4193).
    Private,
    Range(IpAddr, u8),
}

impl Net {
    pub fn parse(text: &str) -> Result<Vec<Net>, String> {
        let mut nets = Vec::new();
        for part in text.split(',').map(str::trim).filter(|p| !p.is_empty()) {
            if part == "private" {
                nets.push(Net::Private);
                continue;
            }
            let (ip, len) = match part.split_once('/') {
                Some((ip, len)) => (ip, Some(len)),
                None => (part, None),
            };
            let ip: IpAddr = ip
                .parse()
                .map_err(|_| format!("not an address or range: {part}"))?;
            let max = if ip.is_ipv4() { 32 } else { 128 };
            let len = match len {
                Some(len) => len
                    .parse::<u8>()
                    .ok()
                    .filter(|len| *len <= max)
                    .ok_or_else(|| format!("not a prefix length: {part}"))?,
                None => max,
            };
            nets.push(Net::Range(ip, len));
        }
        Ok(nets)
    }

    pub fn contains(&self, ip: IpAddr) -> bool {
        let ip = canonical(ip);
        match *self {
            Net::Private => match ip {
                IpAddr::V4(v4) => v4.is_loopback() || v4.is_private(),
                IpAddr::V6(v6) => v6.is_loopback() || (v6.segments()[0] & 0xfe00) == 0xfc00,
            },
            Net::Range(net, len) => match (canonical(net), ip) {
                (IpAddr::V4(net), IpAddr::V4(ip)) => {
                    let mask = u32::MAX.checked_shl(32 - u32::from(len)).unwrap_or(0);
                    u32::from(net) & mask == u32::from(ip) & mask
                }
                (IpAddr::V6(net), IpAddr::V6(ip)) => {
                    let mask = u128::MAX.checked_shl(128 - u32::from(len)).unwrap_or(0);
                    u128::from(net) & mask == u128::from(ip) & mask
                }
                _ => false,
            },
        }
    }
}

/// An IPv4 address that came as IPv6 (`::ffff:a.b.c.d`), as IPv4.
pub fn canonical(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(v6) => v6
            .to_ipv4_mapped()
            .map(IpAddr::V4)
            .unwrap_or(IpAddr::V6(v6)),
        v4 => v4,
    }
}

fn flag(value: Option<String>) -> bool {
    value.is_some_and(|v| matches!(v.trim(), "1" | "true" | "yes"))
}

impl Config {
    /// The settings from the environment:
    ///
    /// | Variable | Default |
    /// | --- | --- |
    /// | `DIRAC_SERVER_LISTEN` | `127.0.0.1:8787` |
    /// | `DIRAC_SERVER_DATA` | `./data` |
    /// | `DIRAC_SERVER_WEB` | `./web` |
    /// | `DIRAC_SERVER_SECRET_FILE` | `sign-in-secret` in the data folder |
    /// | `DIRAC_SERVER_ORIGIN` | none |
    /// | `DIRAC_SERVER_TRUSTED_PROXIES` | none (`private`, addresses, ranges) |
    /// | `DIRAC_SERVER_ALLOW_HTTP` | off |
    /// | `DIRAC_SERVER_DEVICE_NAME` | `Dirac server` |
    /// | `DIRAC_SERVER_PROXY` | none |
    /// | `DIRAC_SERVER_STORE_KEY_FILE` | none (nothing encrypted) |
    /// | `DIRAC_SERVER_CALLS` | `relay` (or `direct`, `off`) |
    /// | `DIRAC_SERVER_TURN_LISTEN` | `0.0.0.0:3478` |
    /// | `DIRAC_SERVER_TURN_HOST` | the page's host |
    /// | `DIRAC_SERVER_TURN_RELAY_IP` | the default route's interface |
    /// | `DIRAC_SERVER_RELAY_PRIVATE` | off |
    pub fn from_env() -> Result<Self, String> {
        let var = |name: &str| std::env::var(name).ok().filter(|v| !v.trim().is_empty());
        let listen = var("DIRAC_SERVER_LISTEN")
            .unwrap_or_else(|| "127.0.0.1:8787".to_owned())
            .parse()
            .map_err(|_| "DIRAC_SERVER_LISTEN is not an address and port".to_owned())?;
        let data_dir = PathBuf::from(var("DIRAC_SERVER_DATA").unwrap_or_else(|| "data".into()));
        let secret_file = var("DIRAC_SERVER_SECRET_FILE")
            .map(PathBuf::from)
            .unwrap_or_else(|| data_dir.join("sign-in-secret"));
        let origin = match var("DIRAC_SERVER_ORIGIN") {
            Some(origin) => Some(check_origin(&origin)?),
            None => None,
        };
        Ok(Self {
            listen,
            web_dir: PathBuf::from(var("DIRAC_SERVER_WEB").unwrap_or_else(|| "web".into())),
            secret_file,
            data_dir,
            origin,
            trusted_proxies: Net::parse(&var("DIRAC_SERVER_TRUSTED_PROXIES").unwrap_or_default())?,
            allow_http: flag(var("DIRAC_SERVER_ALLOW_HTTP")),
            device_name: var("DIRAC_SERVER_DEVICE_NAME").unwrap_or_else(|| "Dirac server".into()),
            proxy: var("DIRAC_SERVER_PROXY"),
            store_key_file: var("DIRAC_SERVER_STORE_KEY_FILE").map(PathBuf::from),
            calls: Calls::parse(var("DIRAC_SERVER_CALLS"))?,
            turn_listen: var("DIRAC_SERVER_TURN_LISTEN")
                .unwrap_or_else(|| "0.0.0.0:3478".to_owned())
                .parse()
                .map_err(|_| "DIRAC_SERVER_TURN_LISTEN is not an address and port".to_owned())?,
            turn_host: var("DIRAC_SERVER_TURN_HOST"),
            turn_relay_ip: match var("DIRAC_SERVER_TURN_RELAY_IP") {
                Some(ip) => Some(
                    ip.trim()
                        .parse()
                        .map_err(|_| "DIRAC_SERVER_TURN_RELAY_IP is not an address".to_owned())?,
                ),
                None => None,
            },
            relay_private: flag(var("DIRAC_SERVER_RELAY_PRIVATE")),
        })
    }
}

/// An origin as browsers write it: scheme, host and port, nothing else.
fn check_origin(origin: &str) -> Result<String, String> {
    let origin = origin.trim().trim_end_matches('/');
    let rest = origin
        .strip_prefix("https://")
        .or_else(|| origin.strip_prefix("http://"))
        .ok_or("DIRAC_SERVER_ORIGIN must start with https:// or http://")?;
    if rest.is_empty() || rest.contains(['/', '?', '#', '@']) {
        return Err(
            "DIRAC_SERVER_ORIGIN must be a scheme and a host, such as https://dirac.example.org"
                .into(),
        );
    }
    // Browsers leave out the port that is the scheme's own.
    let own = if origin.starts_with("https:") {
        ":443"
    } else {
        ":80"
    };
    let origin = origin.strip_suffix(own).unwrap_or(origin);
    Ok(origin.to_ascii_lowercase())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranges_hold_what_they_should() {
        let nets = Net::parse("private, 203.0.113.0/24, 2001:db8::1").unwrap();
        let ip = |s: &str| s.parse::<IpAddr>().unwrap();
        let held = |s: &str| nets.iter().any(|n| n.contains(ip(s)));
        assert!(held("127.0.0.1"));
        assert!(held("172.18.0.4"));
        assert!(held("::ffff:10.1.2.3"));
        assert!(held("fd00::5"));
        assert!(held("203.0.113.77"));
        assert!(held("2001:db8::1"));
        assert!(!held("2001:db8::2"));
        assert!(!held("198.51.100.1"));
        assert!(Net::parse("10.0.0.0/33").is_err());
        assert!(Net::parse("everyone").is_err());
    }

    #[test]
    fn public_addresses_are_the_internets() {
        let ip = |s: &str| s.parse::<IpAddr>().unwrap();
        for open in [
            "93.184.215.14",
            "2606:4700::1111",
            "::ffff:93.184.215.14",
            "64:ff9b::5db8:d70e",
        ] {
            assert!(public(ip(open)), "{open}");
        }
        for closed in [
            "127.0.0.1",
            "10.1.2.3",
            "172.20.0.2",
            "192.168.7.5",
            "169.254.169.254",
            "100.64.0.1",
            "0.0.0.0",
            "224.0.0.1",
            "198.18.0.1",
            "192.0.2.10",
            "::1",
            "fd00::1",
            "fe80::1",
            "::ffff:10.0.0.1",
            "2001:db8::1",
            // An IPv4 address of those in an IPv6 one: NAT64, 6to4.
            "64:ff9b::a00:1",
            "64:ff9b::7f00:1",
            "2002:c0a8:705::1",
            "64:ff9b:1::a00:1",
            "192.0.0.1",
        ] {
            assert!(!public(ip(closed)), "{closed}");
        }
    }

    #[test]
    fn calls_go_through_the_server_unless_the_owner_says_otherwise() {
        assert_eq!(Calls::parse(None).unwrap(), Calls::Relay);
        assert_eq!(Calls::parse(Some("off".into())).unwrap(), Calls::Off);
        assert_eq!(
            Calls::parse(Some(" direct ".into())).unwrap(),
            Calls::Direct
        );
        assert_eq!(Calls::parse(Some("relay".into())).unwrap(), Calls::Relay);
        assert!(Calls::parse(Some("on".into())).is_err());
    }

    #[test]
    fn an_origin_is_only_scheme_and_host() {
        assert_eq!(
            check_origin("https://Dirac.Example.org/").unwrap(),
            "https://dirac.example.org"
        );
        // As browsers write it: without the scheme's own port.
        for (given, origin) in [
            ("https://dirac.example.org:443", "https://dirac.example.org"),
            ("http://dirac.example.org:80/", "http://dirac.example.org"),
            ("https://[2001:db8::1]:443", "https://[2001:db8::1]"),
            (
                "https://dirac.example.org:8443",
                "https://dirac.example.org:8443",
            ),
            (
                "https://dirac.example.org:80",
                "https://dirac.example.org:80",
            ),
        ] {
            assert_eq!(check_origin(given).unwrap(), origin);
        }
        assert!(check_origin("dirac.example.org").is_err());
        assert!(check_origin("https://dirac.example.org/app").is_err());
    }
}
