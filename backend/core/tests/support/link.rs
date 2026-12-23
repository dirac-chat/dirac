//! A bad network between the device and a homeserver, as a plane's or a
//! train's: far away, narrow, with stretches in which nothing gets through.
//! It carries bytes, whatever they say, so that TLS and HTTP/2 meet it too.

use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering::SeqCst},
    },
    time::Duration,
};

use super::tokio::{
    self,
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpSocket, TcpStream},
    sync::watch,
    time::Instant,
};

/// How a network is.
#[derive(Clone, Copy, Debug)]
pub struct Quality {
    /// The time a byte takes to the homeserver and its answer back.
    pub round_trip: Duration,
    /// Bytes a second, shared by all connections.
    pub down: u64,
    pub up: u64,
    /// How many of a hundred packets are lost: a connection then stands
    /// still until the packet was sent again.
    pub lost: u64,
}

impl Quality {
    /// As good as it gets.
    pub const GOOD: Self = Self {
        round_trip: Duration::from_millis(40),
        down: 5_000_000,
        up: 2_000_000,
        lost: 0,
    };
    /// A plane's Wi-Fi over a satellite, shared by everyone on board.
    pub const PLANE: Self = Self {
        round_trip: Duration::from_millis(1_500),
        down: 16_000,
        up: 8_000,
        lost: 2,
    };
}

/// What one direction of the network does: when the next byte may go.
#[derive(Default)]
struct Lane(Mutex<Option<Instant>>);

impl Lane {
    /// When `bytes` more are through, one after another with all others.
    fn take(&self, bytes: usize, rate: u64) -> Instant {
        let mut free = self.0.lock().unwrap();
        let from = free.unwrap_or_else(Instant::now).max(Instant::now());
        let through = from + Duration::from_secs_f64(bytes as f64 / rate.max(1) as f64);
        *free = Some(through);
        through
    }
}

struct Shared {
    /// Where connections go (`host:port`).
    to: Mutex<String>,
    quality: Mutex<Quality>,
    down: Lane,
    up: Lane,
    /// Whether anything gets through.
    open: watch::Sender<bool>,
    /// Raised to end every connection there is.
    cuts: watch::Sender<u64>,
    /// Raised to have the connections there are carry nothing anymore, with
    /// no word of it to either end.
    lost: watch::Sender<u64>,
    dice: AtomicU64,
    /// Bytes that got through, down and up.
    pub down_bytes: AtomicU64,
    pub up_bytes: AtomicU64,
    connections: AtomicU64,
}

/// The network in front of one homeserver.
pub struct Link {
    pub port: u16,
    shared: Arc<Shared>,
    _accepting: tokio::task::JoinHandle<()>,
}

/// What a packet carries.
const PACKET: u32 = 1_400;
/// What the network holds of a connection that sends faster than it carries.
const HELD: u32 = 24;

impl Link {
    /// A network to the server at `to` (`host:port`).
    pub async fn start(to: &str, quality: Quality) -> Self {
        let listener = TcpSocket::new_v4().expect("a socket");
        // What a device has sent stays with it until the network takes it.
        listener
            .set_recv_buffer_size(HELD * PACKET)
            .expect("a buffer");
        listener
            .bind("127.0.0.1:0".parse().expect("an address"))
            .expect("a port");
        // Packets as they are outside: a device with larger ones holds more of
        // what it sends than any network has it hold.
        #[cfg(unix)]
        socket2::SockRef::from(&listener)
            .set_tcp_mss(PACKET)
            .expect("a packet's size");
        let listener = listener.listen(128).expect("a port");
        let port = listener.local_addr().expect("the port").port();
        let shared = Arc::new(Shared {
            to: Mutex::new(to.to_owned()),
            quality: Mutex::new(quality),
            down: Lane::default(),
            up: Lane::default(),
            open: watch::Sender::new(true),
            cuts: watch::Sender::new(0),
            lost: watch::Sender::new(0),
            dice: AtomicU64::new(0x9E37_79B9_7F4A_7C15),
            down_bytes: AtomicU64::new(0),
            up_bytes: AtomicU64::new(0),
            connections: AtomicU64::new(0),
        });
        let at = shared.clone();
        let accepting = tokio::spawn(async move {
            while let Ok((device, _)) = listener.accept().await {
                let shared = at.clone();
                let to = shared.to.lock().unwrap().clone();
                tokio::spawn(async move {
                    let mut cuts = shared.cuts.subscribe();
                    tokio::select! {
                        _ = carry(device, &to, &shared) => {}
                        _ = cuts.changed() => {}
                    }
                });
            }
        });
        Self {
            port,
            shared,
            _accepting: accepting,
        }
    }

    pub fn be(&self, quality: Quality) {
        *self.shared.quality.lock().unwrap() = quality;
    }

    /// Has every connection from now on lead to another server, and ends those
    /// there are.
    pub fn lead(&self, to: &str) {
        *self.shared.to.lock().unwrap() = to.to_owned();
        self.cut();
    }

    /// Whether anything gets through. Connections stay as they are.
    pub fn open(&self, open: bool) {
        self.shared.open.send_replace(open);
    }

    /// Ends every connection there is.
    pub fn cut(&self) {
        self.shared.cuts.send_modify(|cuts| *cuts += 1);
    }

    /// Loses every connection there is: nothing gets through on them anymore,
    /// and neither end is told, as when the network gave the device another
    /// address on the way. New ones work.
    pub fn lose(&self) {
        self.shared.lost.send_modify(|lost| *lost += 1);
    }

    /// The bytes that got through so far, down and up, and the connections
    /// made.
    pub fn carried(&self) -> (u64, u64, u64) {
        (
            self.shared.down_bytes.load(SeqCst),
            self.shared.up_bytes.load(SeqCst),
            self.shared.connections.load(SeqCst),
        )
    }
}

async fn carry(device: TcpStream, to: &str, shared: &Arc<Shared>) -> std::io::Result<()> {
    shared.connections.fetch_add(1, SeqCst);
    let lost = *shared.lost.borrow();
    let _ = device.set_nodelay(true);
    // The connection is made: there and back.
    passes(shared, lost).await;
    let round_trip = shared.quality.lock().unwrap().round_trip;
    tokio::time::sleep(round_trip).await;
    let server = TcpStream::connect(to).await?;
    let _ = server.set_nodelay(true);
    let (from_device, to_device) = device.into_split();
    let (from_server, to_server) = server.into_split();
    tokio::try_join!(
        one_way(from_device, to_server, shared, lost, false),
        one_way(from_server, to_device, shared, lost, true),
    )?;
    Ok(())
}

/// Waits until something gets through on a connection made when so many had
/// been `lost`.
async fn passes(shared: &Shared, lost: u64) {
    let mut open = shared.open.subscribe();
    let _ = open.wait_for(|open| *open).await;
    if *shared.lost.borrow() != lost {
        std::future::pending::<()>().await;
    }
}

async fn one_way(
    mut from: tokio::net::tcp::OwnedReadHalf,
    mut to: tokio::net::tcp::OwnedWriteHalf,
    shared: &Arc<Shared>,
    lost: u64,
    down: bool,
) -> std::io::Result<()> {
    let (sent, mut coming) = tokio::sync::mpsc::channel::<(Instant, Vec<u8>)>(HELD as usize);
    // Its end closes the channel, and the rest is written.
    let reading = async move {
        let mut packet = [0; PACKET as usize];
        // Bytes of one connection stay in order: what comes after a lost
        // packet waits for it.
        let mut after = Instant::now();
        loop {
            let read = from.read(&mut packet).await?;
            if read == 0 {
                return Ok::<_, std::io::Error>(());
            }
            passes(shared, lost).await;
            let quality = *shared.quality.lock().unwrap();
            let (lane, rate) = match down {
                true => (&shared.down, quality.down),
                false => (&shared.up, quality.up),
            };
            let mut there = lane.take(read, rate) + quality.round_trip / 2;
            if roll(&shared.dice) % 100 < quality.lost {
                there += quality.round_trip + Duration::from_millis(200);
            }
            after = after.max(there);
            if sent.send((after, packet[..read].to_vec())).await.is_err() {
                return Ok(());
            }
        }
    };
    let writing = async {
        while let Some((there, bytes)) = coming.recv().await {
            tokio::time::sleep_until(there).await;
            passes(shared, lost).await;
            to.write_all(&bytes).await?;
            let carried = match down {
                true => &shared.down_bytes,
                false => &shared.up_bytes,
            };
            carried.fetch_add(bytes.len() as u64, SeqCst);
        }
        to.shutdown().await
    };
    tokio::try_join!(reading, writing).map(|_| ())
}

/// The next throw of dice that fall the same way in every run.
fn roll(dice: &AtomicU64) -> u64 {
    let mut now = dice.load(SeqCst);
    now ^= now << 13;
    now ^= now >> 7;
    now ^= now << 17;
    dice.store(now, SeqCst);
    now >> 11
}
