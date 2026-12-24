//! Whose program is at the other end of a connection from this computer: the
//! desktop app's browser tabs are for the browsers of the app's own user.
//! Linux and macOS name the user of every connection. Windows names its
//! program, and where that one runs: in the desktop session of who started
//! it, or as a service.

#[cfg(any(target_os = "linux", target_os = "macos", test))]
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
        tracing::warn!("the system does not tell whose connections come to the browser tabs");
        return true;
    }
    // SAFETY: it has no conditions and cannot fail.
    let own = unsafe { libc::geteuid() };
    tables
        .iter()
        .find_map(|table| user_of(table, client, port))
        .is_some_and(|user| user == own)
}

/// Whether the program that connected from `client` to `port` here belongs to
/// this program's user: it runs in the same desktop session, or as the same
/// user in another. A service, which only an administrator installs (a virus
/// scanner that looks through a browser's connections), counts too, and so
/// does a program the system does not tell.
#[cfg(windows)]
pub fn is_own_user(client: SocketAddr, port: u16) -> bool {
    let Some(process) = windows::process_of(client, port) else {
        return true;
    };
    let sessions = (
        windows::session_of(process),
        windows::session_of(std::process::id()),
    );
    match sessions {
        (Some(theirs), Some(own)) => {
            theirs == own || theirs == windows::SERVICES || windows::is_own(process)
        }
        _ => true,
    }
}

/// Whether the program that connected from `client` to `port` here runs as
/// this program's user, or as root, as an app that filters a Mac's
/// connections does. True where the system does not tell.
#[cfg(target_os = "macos")]
pub fn is_own_user(client: SocketAddr, port: u16) -> bool {
    // SAFETY: it has no conditions and cannot fail.
    let own = unsafe { libc::geteuid() };
    match macos_list() {
        Ok(list) => belongs(ends(&list, client, port), own),
        Err(error) => {
            tracing::warn!(%error, "the system does not tell whose connections come to the browser tabs");
            true
        }
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
pub fn is_own_user(_client: SocketAddr, _port: u16) -> bool {
    true
}

/// The TCP connections of this Mac, as the system's `netstat` asks for them.
#[cfg(target_os = "macos")]
fn macos_list() -> std::io::Result<Vec<u8>> {
    const NAME: &std::ffi::CStr = c"net.inet.tcp.pcblist_n";
    // The list may grow between asking for its size and for itself.
    for _ in 0..8 {
        let mut size = 0;
        // SAFETY: without a place to write to, only the size is written.
        let asked = unsafe {
            libc::sysctlbyname(
                NAME.as_ptr(),
                std::ptr::null_mut(),
                &mut size,
                std::ptr::null_mut(),
                0,
            )
        };
        if asked != 0 {
            return Err(std::io::Error::last_os_error());
        }
        size += size / 4 + 4096;
        let mut list = vec![0u8; size];
        // SAFETY: `list` has `size` bytes; the call writes within them and
        // says how many it wrote.
        let read = unsafe {
            libc::sysctlbyname(
                NAME.as_ptr(),
                list.as_mut_ptr().cast(),
                &mut size,
                std::ptr::null_mut(),
                0,
            )
        };
        if read == 0 {
            list.truncate(size);
            return Ok(list);
        }
        let error = std::io::Error::last_os_error();
        if error.raw_os_error() != Some(libc::ENOMEM) {
            return Err(error);
        }
    }
    Err(std::io::ErrorKind::OutOfMemory.into())
}

/// The users at the two ends of a connection of this computer.
#[cfg(any(target_os = "macos", test))]
#[derive(Debug, Default, PartialEq, Eq)]
struct Ends {
    theirs: Option<u32>,
    /// This program's own end.
    here: Option<u32>,
}

/// Whether the other end is the user `own`'s, or root's. The end here is
/// `own`'s in any case: a list that does not say so is not read right, and
/// tells nothing.
#[cfg(any(target_os = "macos", test))]
fn belongs(ends: Ends, own: u32) -> bool {
    ends.here != Some(own) || ends.theirs.is_none_or(|user| user == own || user == 0)
}

/// The ends of the connection from `client` to `port` in a Mac's list: a
/// head, then for each connection records of its parts, each of which begins
/// with its length and its kind.
#[cfg(any(target_os = "macos", test))]
fn ends(list: &[u8], client: SocketAddr, port: u16) -> Ends {
    /// The addresses (`xinpcb_n`), and the socket (`xsocket_n`) after them.
    const ADDRESSES: u32 = 0x10;
    const SOCKET: u32 = 0x01;
    let client = SocketAddr::new(client.ip().to_canonical(), client.port());
    let number = |record: &[u8], at: usize| {
        let bytes = record.get(at..at + 4)?;
        Some(u32::from_ne_bytes(bytes.try_into().ok()?))
    };
    let address = |record: &[u8], port: usize, ip: usize| {
        let port = u16::from_be_bytes(record.get(port..port + 2)?.try_into().ok()?);
        let ip: [u8; 16] = record.get(ip..ip + 16)?.try_into().ok()?;
        let ip = match *record.get(44)? {
            version if version & 1 != 0 => IpAddr::from([ip[12], ip[13], ip[14], ip[15]]),
            version if version & 2 != 0 => IpAddr::from(ip).to_canonical(),
            _ => return None,
        };
        Some(SocketAddr::new(ip, port))
    };
    let mut ends = Ends::default();
    let mut addresses = None;
    let mut rest = list;
    while let Some(length) = number(rest, 0).map(|length| length as usize) {
        // Lengths are as they are; records begin at multiples of eight.
        let next = length.next_multiple_of(8);
        let Some(record) = rest.get(..length).filter(|_| length >= 8) else {
            break;
        };
        match number(record, 4) {
            Some(ADDRESSES) if length >= 80 => {
                addresses = address(record, 18, 64).zip(address(record, 16, 48));
            }
            Some(SOCKET) if length >= 68 => {
                let user = number(record, 64);
                match addresses.take() {
                    Some((local, remote)) if local == client && remote.port() == port => {
                        ends.theirs = user;
                    }
                    Some((local, remote)) if remote == client && local.port() == port => {
                        ends.here = user;
                    }
                    _ => {}
                }
            }
            _ => {}
        }
        rest = rest.get(next..).unwrap_or_default();
    }
    ends
}

#[cfg(windows)]
mod windows {
    use std::{
        net::{IpAddr, SocketAddr},
        ptr::null_mut,
    };

    use windows_sys::{
        Wdk::System::SystemInformation::{NtQuerySystemInformation, SystemProcessInformation},
        Win32::{
            Foundation::{CloseHandle, HANDLE, NO_ERROR, STATUS_INFO_LENGTH_MISMATCH},
            NetworkManagement::IpHelper::{
                GetExtendedTcpTable, MIB_TCP6ROW_OWNER_PID, MIB_TCPROW_OWNER_PID,
                TCP_TABLE_OWNER_PID_CONNECTIONS,
            },
            Networking::WinSock::{AF_INET, AF_INET6},
            Security::{EqualSid, GetTokenInformation, TOKEN_QUERY, TOKEN_USER, TokenUser},
            System::{
                Threading::{
                    GetCurrentProcess, OpenProcess, OpenProcessToken,
                    PROCESS_QUERY_LIMITED_INFORMATION,
                },
                WindowsProgramming::SYSTEM_PROCESS_INFORMATION,
            },
        },
    };

    /// The session services run in, which nobody signs in to.
    pub const SERVICES: u32 = 0;

    /// How often a list that grows while it is asked for is asked for again.
    const TRIES: u32 = 8;

    /// The process whose connection has the address `client` and goes to
    /// `port`.
    pub fn process_of(client: SocketAddr, port: u16) -> Option<u32> {
        let same = |ip: IpAddr, local: u32, remote: u32| {
            // Ports are in the order of the network, in the lower half.
            let read = |port: u32| u16::from_be(port as u16);
            ip == client.ip().to_canonical() && read(local) == client.port() && read(remote) == port
        };
        match client.ip().to_canonical() {
            IpAddr::V4(_) => rows::<MIB_TCPROW_OWNER_PID>(AF_INET.into())?
                .iter()
                .find(|row| {
                    let ip = IpAddr::from(row.dwLocalAddr.to_ne_bytes());
                    same(ip, row.dwLocalPort, row.dwRemotePort)
                })
                .map(|row| row.dwOwningPid),
            IpAddr::V6(_) => rows::<MIB_TCP6ROW_OWNER_PID>(AF_INET6.into())?
                .iter()
                .find(|row| {
                    let ip = IpAddr::from(row.ucLocalAddr);
                    same(ip, row.dwLocalPort, row.dwRemotePort)
                })
                .map(|row| row.dwOwningPid),
        }
        // None in particular once a connection is closed.
        .filter(|process| *process != 0)
    }

    /// The connections of `family`, whose rows are `Row`: one of the two
    /// types above, all of them numbers.
    fn rows<Row: Copy>(family: u32) -> Option<Vec<Row>> {
        let mut size = 0u32;
        for _ in 0..TRIES {
            // Of numbers as wide as the rows' widest.
            let mut table = vec![0u32; (size as usize).div_ceil(4).max(1)];
            size = (table.len() * 4) as u32;
            // SAFETY: `table` has `size` bytes; the call writes within them
            // and says how many it needs.
            let result = unsafe {
                GetExtendedTcpTable(
                    table.as_mut_ptr().cast(),
                    &mut size,
                    0,
                    family,
                    TCP_TABLE_OWNER_PID_CONNECTIONS,
                    0,
                )
            };
            if result != NO_ERROR {
                continue;
            }
            // How many rows there are, then the rows.
            let (count, rows) = table.split_first()?;
            let count = (*count as usize).min(rows.len() * 4 / size_of::<Row>());
            let rows = rows.as_ptr().cast::<Row>();
            // SAFETY: `count` rows are within the table, which is aligned as
            // they are.
            return Some((0..count).map(|n| unsafe { *rows.add(n) }).collect());
        }
        None
    }

    /// The session a process runs in, which Windows tells everyone.
    pub fn session_of(process: u32) -> Option<u32> {
        let mut size = 1u32 << 18;
        for _ in 0..TRIES {
            let mut list = vec![0u64; (size as usize).div_ceil(8)];
            let room = (list.len() * 8) as u32;
            // SAFETY: `list` has `room` bytes; the call writes within them.
            let status = unsafe {
                NtQuerySystemInformation(
                    SystemProcessInformation,
                    list.as_mut_ptr().cast(),
                    room,
                    &mut size,
                )
            };
            if status == STATUS_INFO_LENGTH_MISMATCH {
                size = size.max(room).saturating_add(1 << 16);
                continue;
            }
            if status < 0 {
                return None;
            }
            let mut at = 0usize;
            while at + size_of::<SYSTEM_PROCESS_INFORMATION>() <= room as usize {
                // SAFETY: the entry, of numbers and addresses, is within the
                // list. It may begin anywhere.
                let entry = unsafe {
                    list.as_ptr()
                        .cast::<u8>()
                        .add(at)
                        .cast::<SYSTEM_PROCESS_INFORMATION>()
                        .read_unaligned()
                };
                if entry.UniqueProcessId.addr() == process as usize {
                    return Some(entry.SessionId);
                }
                if entry.NextEntryOffset == 0 {
                    return None;
                }
                at += entry.NextEntryOffset as usize;
            }
            return None;
        }
        None
    }

    /// Whether a process runs as this one's user. False where this user may
    /// not know.
    pub fn is_own(process: u32) -> bool {
        // SAFETY: the handle is closed below.
        let opened = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, process) };
        if opened.is_null() {
            return false;
        }
        // SAFETY: a handle this process always has.
        let (theirs, own) = (user_of(opened), user_of(unsafe { GetCurrentProcess() }));
        // SAFETY: opened above, and used no more.
        unsafe { CloseHandle(opened) };
        let (Some(theirs), Some(own)) = (theirs, own) else {
            return false;
        };
        // SAFETY: each is a `TOKEN_USER` whose identifier is in the same
        // memory, which lives as long as they do.
        unsafe {
            EqualSid(
                (*theirs.as_ptr().cast::<TOKEN_USER>()).User.Sid,
                (*own.as_ptr().cast::<TOKEN_USER>()).User.Sid,
            ) != 0
        }
    }

    /// The user a process runs as: a `TOKEN_USER` and what it points to.
    fn user_of(process: HANDLE) -> Option<Vec<u64>> {
        let mut token = null_mut();
        // SAFETY: `token` is closed below.
        if unsafe { OpenProcessToken(process, TOKEN_QUERY, &mut token) } == 0 {
            return None;
        }
        // The longest identifier there is takes 68 bytes.
        let mut user = vec![0u64; 16];
        let mut needed = 0;
        // SAFETY: `user` has the size given.
        let read = unsafe {
            GetTokenInformation(
                token,
                TokenUser,
                user.as_mut_ptr().cast(),
                (user.len() * 8) as u32,
                &mut needed,
            )
        };
        // SAFETY: opened above, and used no more.
        unsafe { CloseHandle(token) };
        (read != 0).then_some(user)
    }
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

    /// A Mac's list of connections, given as local and remote address, and
    /// the user.
    fn list(connections: &[(&str, &str, u32)]) -> Vec<u8> {
        let mut list = Vec::new();
        let mut record = |length: usize, kind: u32, set: &dyn Fn(&mut [u8])| {
            let mut bytes = vec![0xee; length];
            bytes[..4].copy_from_slice(&(length as u32).to_ne_bytes());
            bytes[4..8].copy_from_slice(&kind.to_ne_bytes());
            set(&mut bytes);
            bytes.resize(length.next_multiple_of(8), 0);
            list.extend(bytes);
        };
        // The head and the end say how many there are where a record has its
        // kind: here one, and sixteen.
        record(24, 0x01, &|_| {});
        for (local, remote, user) in connections {
            let ends = [local, remote].map(|end| end.parse::<SocketAddr>().unwrap());
            record(100, 0x10, &|bytes| {
                for (end, (port, ip)) in ends.iter().zip([(18, 64), (16, 48)]) {
                    bytes[port..port + 2].copy_from_slice(&end.port().to_be_bytes());
                    match end.ip() {
                        IpAddr::V4(v4) => bytes[ip + 12..ip + 16].copy_from_slice(&v4.octets()),
                        IpAddr::V6(v6) => bytes[ip..ip + 16].copy_from_slice(&v6.octets()),
                    }
                    bytes[44] = if end.is_ipv4() { 1 } else { 2 };
                }
            });
            record(76, 0x01, &|bytes| {
                bytes[64..68].copy_from_slice(&user.to_ne_bytes());
            });
            for kind in [0x02, 0x04, 0x08, 0x20] {
                record(204, kind, &|_| {});
            }
        }
        record(24, 0x10, &|_| {});
        list
    }

    #[test]
    fn a_macs_list_names_the_users_of_both_ends() {
        let client = |text: &str| text.parse::<SocketAddr>().unwrap();
        let connected = |theirs, here| {
            list(&[
                ("127.0.0.1:43001", "127.0.0.1:50001", 7),
                ("127.0.0.1:50000", "127.0.0.1:43001", theirs),
                ("127.0.0.1:43001", "127.0.0.1:50000", here),
                ("[::1]:50000", "[::1]:43001", 503),
                ("[::1]:43001", "[::1]:50000", 501),
            ])
        };
        let v4 = client("127.0.0.1:50000");
        let of = |theirs, here| Ends {
            theirs: Some(theirs),
            here: Some(here),
        };
        let whole = connected(502, 501);
        assert_eq!(ends(&whole, v4, 43001), of(502, 501));
        assert_eq!(ends(&whole, client("[::1]:50000"), 43001), of(503, 501));
        assert_eq!(
            ends(&whole, client("[::ffff:127.0.0.1]:50000"), 43001),
            of(502, 501)
        );
        assert_eq!(ends(&whole, v4, 43002), Ends::default());

        // One's own and root's are let in, another's is not.
        for (theirs, let_in) in [(501, true), (0, true), (502, false)] {
            assert_eq!(
                belongs(ends(&connected(theirs, 501), v4, 43001), 501),
                let_in
            );
        }
        // Nothing is made of a list that is cut off, or that does not have
        // this program's own end as its own user's.
        assert!(belongs(ends(&connected(502, 77), v4, 43001), 501));
        assert!(belongs(Ends::default(), 501));
        for cut in 0..whole.len() {
            let ends = ends(&whole[..cut], v4, 43001);
            assert!(ends == of(502, 501) || belongs(ends, 501), "{cut}");
        }
        // A length of nothing, and one beyond the end.
        assert_eq!(ends(&[0; 64], v4, 43001), Ends::default());
        assert_eq!(ends(&[0xff; 64], v4, 43001), Ends::default());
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
            #[cfg(target_os = "macos")]
            {
                // SAFETY: it has no conditions and cannot fail.
                let own = Some(unsafe { libc::geteuid() });
                let both = Ends {
                    theirs: own,
                    here: own,
                };
                let list = macos_list().unwrap();
                assert_eq!(ends(&list, client, port), both, "{ip}");
                assert_eq!(ends(&list, client, port ^ 1), Ends::default(), "{ip}");
            }
            #[cfg(windows)]
            {
                let process = windows::process_of(client, port);
                assert_eq!(process, Some(std::process::id()), "{ip}");
                assert_eq!(windows::process_of(client, port ^ 1), None, "{ip}");
            }
            drop(connected);
        }
    }

    #[test]
    #[cfg(windows)]
    fn windows_tells_where_a_program_runs_and_whose_it_is() {
        let own = std::process::id();
        assert!(windows::session_of(own).is_some());
        assert!(windows::is_own(own));
        // No process has a number that is not a multiple of four.
        assert_eq!(windows::session_of(own + 1), None);
        assert!(!windows::is_own(0));
    }
}
