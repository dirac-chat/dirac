//! Whose program is at the other end of a connection from this computer: the
//! desktop app's opening address is for a browser of the app's own user. Only
//! Linux is asked: Windows and macOS keep the address between the app and the
//! browser.

#[cfg(any(target_os = "linux", test))]
use std::net::IpAddr;
use std::net::SocketAddr;

/// Whether the program that connected from `client` to `port` here runs as
/// this program's user. False when no such connection is open; true where
/// the system does not tell.
#[cfg(target_os = "linux")]
pub fn is_own_user(client: SocketAddr, port: u16) -> bool {
    let tables: Vec<String> = ["/proc/self/net/tcp", "/proc/self/net/tcp6"]
        .iter()
        .filter_map(|table| std::fs::read_to_string(table).ok())
        .collect();
    if tables.is_empty() {
        tracing::warn!("the system does not tell whose connection an opening address came by");
        return true;
    }
    // SAFETY: it has no conditions and cannot fail.
    let own = unsafe { libc::geteuid() };
    tables
        .iter()
        .find_map(|table| user_of(table, client, port))
        .is_some_and(|user| user == own)
}

#[cfg(not(target_os = "linux"))]
pub fn is_own_user(_client: SocketAddr, _port: u16) -> bool {
    true
}

/// The user whose socket in `table` (`/proc/net/tcp` or `tcp6`) has the
/// address `client` and is connected to `port`.
#[cfg(any(target_os = "linux", test))]
fn user_of(table: &str, client: SocketAddr, port: u16) -> Option<u32> {
    table.lines().skip(1).find_map(|line| {
        // sl, local address, remote address, state, queues, timer,
        // retransmits, user, ...
        let mut fields = line.split_whitespace().skip(1);
        let local = address(fields.next()?)?;
        let remote = address(fields.next()?)?;
        let same = local.port() == client.port()
            && local.ip() == client.ip().to_canonical()
            && remote.port() == port;
        same.then(|| fields.nth(4)?.parse().ok()).flatten()
    })
}

/// An address as these tables write it: words of four bytes in the order of
/// this machine, then the port.
#[cfg(any(target_os = "linux", test))]
fn address(text: &str) -> Option<SocketAddr> {
    let (ip, port) = text.split_once(':')?;
    let words = (0..ip.len() / 8)
        .map(|i| u32::from_str_radix(ip.get(i * 8..i * 8 + 8)?, 16).ok())
        .map(|word| word.map(u32::to_ne_bytes))
        .collect::<Option<Vec<_>>>()?
        .concat();
    let ip = match words.len() {
        4 => IpAddr::from(<[u8; 4]>::try_from(words).ok()?),
        16 => IpAddr::from(<[u8; 16]>::try_from(words).ok()?),
        _ => return None,
    };
    Some(SocketAddr::new(
        ip.to_canonical(),
        u16::from_str_radix(port, 16).ok()?,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[cfg(target_endian = "little")]
    fn the_user_is_the_connecting_sockets() {
        let v4 = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:A7F9 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1 1 0 100 0 0 10 0
   1: 0100007F:A7F9 0100007F:C350 01 00000000:00000000 00:00000000 00000000  1000        0 2 1 0 20 4 30 10 -1
   2: 0100007F:C350 0100007F:A7F9 01 00000000:00000000 00:00000000 00000000  1001        0 3 1 0 20 4 30 10 -1
";
        let client = |text: &str| text.parse::<SocketAddr>().unwrap();
        assert_eq!(user_of(v4, client("127.0.0.1:50000"), 43001), Some(1001));
        assert_eq!(
            user_of(v4, client("[::ffff:127.0.0.1]:50000"), 43001),
            Some(1001)
        );
        assert_eq!(user_of(v4, client("127.0.0.1:50001"), 43001), None);
        assert_eq!(user_of(v4, client("127.0.0.1:50000"), 43002), None);
        assert_eq!(user_of(v4, client("[::1]:50000"), 43001), None);
        let v6 = "  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000000000000000000001000000:C350 00000000000000000000000001000000:A7F9 01 00000000:00000000 00:00000000 00000000  1002        0 4 1 0 20 4 30 10 -1
   1: 0000000000000000FFFF00000100007F:C351 0000000000000000FFFF00000100007F:A7F9 01 00000000:00000000 00:00000000 00000000  1003        0 5 1 0 20 4 30 10 -1
";
        assert_eq!(user_of(v6, client("[::1]:50000"), 43001), Some(1002));
        assert_eq!(user_of(v6, client("127.0.0.1:50001"), 43001), Some(1003));
        assert_eq!(user_of("", client("127.0.0.1:50000"), 43001), None);
        assert_eq!(
            user_of("x\n0: zz:1 0:0", client("127.0.0.1:1"), 43001),
            None
        );
    }

    #[test]
    fn a_connection_of_this_program_is_its_users() {
        for ip in ["127.0.0.1", "::1"] {
            let Ok(listener) = std::net::TcpListener::bind((ip, 0)) else {
                continue;
            };
            let port = listener.local_addr().unwrap().port();
            let connected = std::net::TcpStream::connect((ip, port)).unwrap();
            let (_accepted, client) = listener.accept().unwrap();
            assert!(is_own_user(client, port), "{ip}");
            drop(connected);
        }
    }
}
