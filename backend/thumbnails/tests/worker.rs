//! The thumbnail worker as a process of its own, fed pictures through
//! `dirac_thumbnails::start`, and what it can do once it is shut in. The
//! program is this crate's own; with `DIRAC_THUMBNAIL_WORKER` set, that one:
//! the server's or the desktop app's, as they run it.

use std::time::{Duration, Instant};

use dirac_thumbnails::{
    Refusal, WALL_TIME, WORKER, WORKER_MEMORY,
    start::{Worker, in_worker},
};
use image::{ImageEncoder, Rgb, RgbImage, codecs::jpeg::JpegEncoder, codecs::png::PngEncoder};

/// The program that runs as the worker.
fn program() -> std::ffi::OsString {
    std::env::var_os("DIRAC_THUMBNAIL_WORKER")
        .unwrap_or_else(|| env!("CARGO_BIN_EXE_dirac-thumbnails").into())
}

fn worker() -> Worker {
    Worker::new(program(), [WORKER])
}

fn jpeg(width: u32, height: u32) -> Vec<u8> {
    let picture = RgbImage::from_fn(width, height, |x, y| {
        Rgb([(x * 7) as u8, (y * 5) as u8, ((x ^ y) * 3) as u8])
    });
    let mut out = Vec::new();
    JpegEncoder::new_with_quality(&mut out, 90)
        .encode_image(&picture)
        .unwrap();
    out
}

fn png(width: u32, height: u32) -> Vec<u8> {
    let picture = RgbImage::from_pixel(width, height, Rgb([20, 120, 220]));
    let mut out = Vec::new();
    PngEncoder::new(&mut out)
        .write_image(
            picture.as_raw(),
            width,
            height,
            image::ExtendedColorType::Rgb8,
        )
        .unwrap();
    out
}

/// A PNG whose header claims `width` × `height`, with a few bytes of data.
fn claimed_png(width: u32, height: u32) -> Vec<u8> {
    let mut bytes = png(8, 8);
    // IHDR's width and height sit right after the signature, the chunk's
    // length and its type; its CRC, over the type and the data, follows.
    bytes[16..20].copy_from_slice(&width.to_be_bytes());
    bytes[20..24].copy_from_slice(&height.to_be_bytes());
    let crc = crc32(&bytes[12..29]);
    bytes[29..33].copy_from_slice(&crc.to_be_bytes());
    bytes
}

fn crc32(data: &[u8]) -> u32 {
    let mut c = 0xffff_ffffu32;
    for byte in data {
        c ^= u32::from(*byte);
        for _ in 0..8 {
            c = if c & 1 == 1 {
                0xedb8_8320 ^ (c >> 1)
            } else {
                c >> 1
            };
        }
    }
    !c
}

/// The largest resident size of any child this process has waited for, in
/// bytes: on Linux, as elsewhere that is the one which takes all it can get
/// (`the_worker_is_held_to_its_memory`).
#[cfg(target_os = "linux")]
fn children_peak() -> u64 {
    // SAFETY: getrusage writes into the zeroed struct it is given.
    let mut usage: libc::rusage = unsafe { std::mem::zeroed() };
    unsafe { libc::getrusage(libc::RUSAGE_CHILDREN, &mut usage) };
    usage.ru_maxrss as u64 * 1024
}

#[cfg(not(target_os = "linux"))]
fn children_peak() -> u64 {
    0
}

#[tokio::test]
async fn a_photo_is_made_small_in_the_worker() {
    let photo = jpeg(4000, 3000);
    let started = Instant::now();
    let (thumbnail, mime) = in_worker(&worker(), &photo, 600, 800).await.unwrap();
    let took = started.elapsed();
    assert_eq!(mime, "image/jpeg");
    let small = image::load_from_memory(&thumbnail).unwrap();
    assert_eq!((small.width(), small.height()), (600, 450));
    eprintln!(
        "worker: a 12-megapixel JPEG ({} bytes) in {took:?}, {} bytes out, \
         children's peak memory {} MB",
        photo.len(),
        thumbnail.len(),
        children_peak() / (1024 * 1024)
    );
}

#[tokio::test]
async fn the_largest_picture_decoded_stays_within_the_cap() {
    // 6000 × 6000 is 36 megapixels, under the 40 that are decoded: the most
    // a worker is meant to need.
    let picture = png(6000, 6000);
    let started = Instant::now();
    let (thumbnail, mime) = in_worker(&worker(), &picture, 600, 800).await.unwrap();
    let took = started.elapsed();
    assert_eq!(mime, "image/jpeg");
    let small = image::load_from_memory(&thumbnail).unwrap();
    assert_eq!((small.width(), small.height()), (600, 600));
    let peak = children_peak();
    eprintln!(
        "worker: a 36-megapixel PNG in {took:?}, children's peak memory {} MB",
        peak / (1024 * 1024)
    );
    assert!(peak < WORKER_MEMORY, "{peak}");
    assert!(took < WALL_TIME, "{took:?}");
}

#[tokio::test]
async fn a_decompression_bomb_is_refused_from_its_header() {
    for (width, height) in [(100_000, 100_000), (11_000, 11_000), (20_000, 100)] {
        let started = Instant::now();
        let refused = in_worker(&worker(), &claimed_png(width, height), 600, 800).await;
        let took = started.elapsed();
        // Refused by the worker from the header, in its words.
        assert!(
            matches!(&refused, Err(Refusal::Undecodable(why))
                if why.contains("larger") || why.contains("limit")),
            "{width} × {height}: {refused:?}"
        );
        assert!(took < Duration::from_secs(2), "{took:?}");
    }
}

#[tokio::test]
async fn damaged_pictures_are_refused_and_the_worker_ends() {
    let photo = jpeg(800, 600);
    let truncated = &photo[..photo.len() / 3];
    // A JPEG with its data scrambled after the header.
    let mut scrambled = photo.clone();
    for (i, byte) in scrambled.iter_mut().enumerate().skip(400) {
        *byte = (i * 31 % 251) as u8;
    }
    let mut garbage = vec![0xff, 0xd8, 0xff];
    garbage.extend((0..5000).map(|i| (i * 13 % 256) as u8));
    for (name, bytes) in [
        ("truncated", truncated),
        ("scrambled", &scrambled[..]),
        ("garbage", &garbage[..]),
    ] {
        match in_worker(&worker(), bytes, 600, 800).await {
            // A truncated JPEG may still decode to a grey lower part; what
            // matters is that it ends, answers and does not take long.
            Ok((thumbnail, _)) => {
                image::load_from_memory(&thumbnail).unwrap();
            }
            Err(Refusal::Undecodable(_) | Refusal::Fits) => {}
            Err(other) => panic!("{name}: {other:?}"),
        }
    }
}

#[tokio::test]
async fn other_formats_never_reach_a_worker() {
    // A program that does not exist: had a worker been started, the answer
    // would be a worker failure, not a refusal of the format.
    let missing = Worker::new("/nonexistent/thumbnail-worker", [WORKER]);
    assert_eq!(
        in_worker(
            &missing,
            b"<svg xmlns=\"http://www.w3.org/2000/svg\"/>",
            600,
            800
        )
        .await,
        Err(Refusal::Format)
    );
}

#[tokio::test]
async fn a_picture_as_small_as_a_thumbnail_is_not_made_anew() {
    assert_eq!(
        in_worker(&worker(), &jpeg(400, 300), 600, 800).await,
        Err(Refusal::Fits)
    );
}

#[cfg(unix)]
#[tokio::test]
async fn a_worker_that_does_not_answer_is_killed_and_gone() {
    // A stand-in that never answers, and says which process it is.
    let pid_file = std::env::temp_dir().join(format!("dirac-stuck-worker-{}", std::process::id()));
    let stuck = Worker::new(
        "/bin/sh",
        [
            "-c".to_owned(),
            format!("echo $$ > '{}'; exec sleep 600", pid_file.display()),
        ],
    );
    let started = Instant::now();
    let refused = in_worker(&stuck, &jpeg(64, 64), 600, 800).await;
    let took = started.elapsed();
    assert!(matches!(refused, Err(Refusal::Worker(_))), "{refused:?}");
    assert!(
        took >= WALL_TIME && took < WALL_TIME + Duration::from_secs(5),
        "{took:?}"
    );
    let pid = std::fs::read_to_string(&pid_file).unwrap();
    let _ = std::fs::remove_file(&pid_file);
    // Killed and reaped: not even a zombie is left of it.
    // SAFETY: signal 0 only asks whether the process is there.
    let there = unsafe { libc::kill(pid.trim().parse().unwrap(), 0) } == 0;
    assert!(!there, "process {} is still there", pid.trim());
}

/// The worker's confinement on Linux, as the kernel reports it.
#[cfg(target_os = "linux")]
mod confinement {
    use std::{
        os::unix::process::{CommandExt, ExitStatusExt},
        process::{Command, Stdio},
        time::{Duration, Instant},
    };

    fn bin() -> Command {
        let mut command = Command::new(super::program());
        command.arg("thumbnail-worker").env_clear();
        command
    }

    #[test]
    fn a_waiting_worker_is_shut_in() {
        let mut command = bin();
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .current_dir(env!("CARGO_MANIFEST_DIR"));
        // SAFETY: open and dup2 are async-signal-safe; the descriptor is
        // left to the worker without close-on-exec, as a careless parent
        // would leave one.
        unsafe {
            command.pre_exec(|| {
                let fd = libc::open(c"/dev/null".as_ptr(), libc::O_RDONLY);
                if fd < 0 || libc::dup2(fd, 7) < 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let mut child = command.spawn().unwrap();
        let proc = format!("/proc/{}", child.id());
        // It shuts itself in before it reads anything, so while it waits on
        // its input it is shut in.
        let started = Instant::now();
        let status = loop {
            let status = std::fs::read_to_string(format!("{proc}/status")).unwrap();
            if status.contains("Seccomp:\t2") || started.elapsed() > Duration::from_secs(5) {
                break status;
            }
            std::thread::sleep(Duration::from_millis(20));
        };
        let limits = std::fs::read_to_string(format!("{proc}/limits")).unwrap();
        let statm = std::fs::read_to_string(format!("{proc}/statm")).unwrap();
        let mut fds: Vec<String> = std::fs::read_dir(format!("{proc}/fd"))
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        fds.sort();
        let cwd = std::fs::read_link(format!("{proc}/cwd")).unwrap();
        child.kill().unwrap();
        child.wait().unwrap();
        assert!(status.contains("Seccomp:\t2"), "{status}");
        assert!(status.contains("NoNewPrivs:\t1"), "{status}");
        let limit = |name: &str| {
            limits
                .lines()
                .find(|line| line.starts_with(name))
                .unwrap_or_else(|| panic!("{name} in {limits}"))
                .split_whitespace()
                .skip(name.split_whitespace().count())
                .take(2)
                .collect::<Vec<_>>()
        };
        // Beyond what it was mapped to before it shut itself in, which is
        // about what it has now.
        let pages: u64 = statm.split(' ').next().unwrap().parse().unwrap();
        // SAFETY: sysconf with a valid name.
        let mapped = pages * unsafe { libc::sysconf(libc::_SC_PAGESIZE) } as u64;
        let memory: Vec<u64> = limit("Max address space")
            .iter()
            .map(|bytes| bytes.parse().expect("a limit"))
            .collect();
        assert_eq!(memory[0], memory[1]);
        let beyond = memory[0] - dirac_thumbnails::WORKER_MEMORY;
        assert!(
            beyond.abs_diff(mapped) < 16 * 1024 * 1024,
            "{beyond} beyond the allowance, {mapped} mapped"
        );
        assert!(status.contains("Threads:\t1\n"), "{status}");
        eprintln!("worker: {} MB mapped", mapped / (1024 * 1024));
        let cpu = dirac_thumbnails::WORKER_CPU_SECONDS.to_string();
        assert_eq!(limit("Max cpu time"), [cpu.as_str(), cpu.as_str()]);
        assert_eq!(limit("Max file size"), ["0", "0"]);
        assert_eq!(fds, ["0", "1", "2"], "only its standard streams");
        assert_eq!(cwd, std::path::Path::new("/"));
    }

    fn probe(name: &str, value: &str) -> std::process::Output {
        bin()
            .args(["--probe", name, value])
            .stdin(Stdio::null())
            .output()
            .unwrap()
    }

    /// Every way out kills it, whatever it names.
    #[test]
    fn a_worker_that_tries_anything_else_is_killed() {
        for (name, value) in [
            ("read", "/etc/hostname"),
            ("list", "/"),
            ("write", "/tmp/dirac-thumbnail-probe"),
            ("connect", "127.0.0.1:9"),
            ("run", "/bin/true"),
        ] {
            let ended = probe(name, value);
            assert_eq!(
                ended.status.signal(),
                Some(libc::SIGSYS),
                "{name}: {:?}",
                ended.status
            );
        }
    }

    #[test]
    fn landlock_alone_denies_the_worker_files_and_the_network() {
        let ended = probe("landlock", "");
        let said = String::from_utf8_lossy(&ended.stdout);
        let kernel_has_it = std::fs::read_to_string("/sys/kernel/security/lsm")
            .is_ok_and(|lsm| lsm.split(',').any(|m| m.trim() == "landlock"));
        if ended.status.code() == Some(5) && !kernel_has_it {
            eprintln!("this kernel has no Landlock: the seccomp filter alone shuts the worker in");
            return;
        }
        assert_eq!(ended.status.code(), Some(0), "{said}");
        assert!(said.contains("listed false"), "{said}");
    }
}

/// The worker's confinement where an attempt at anything else is refused
/// rather than deadly: macOS and Windows.
#[cfg(any(target_os = "macos", windows))]
mod confinement {
    use dirac_thumbnails::{
        WORKER, WORKER_CPU_SECONDS, WORKER_MEMORY, exit,
        start::{Ended, Worker, run},
    };

    /// What the worker does when it tries `name` with `value`.
    async fn probe(name: &str, value: &str) -> Ended {
        let worker = Worker::new(super::program(), [WORKER, "--probe", name, value]);
        let ended = run(&worker, &[]).await.unwrap();
        eprintln!(
            "{name}: {} {}",
            ended.how,
            String::from_utf8_lossy(&ended.out).trim()
        );
        assert_ne!(ended.code, Some(exit::NO_SANDBOX), "{name}: {ended:?}");
        ended
    }

    async fn denied(name: &str, value: &str) {
        let ended = probe(name, value).await;
        // Windows' sockets do not even begin there (WSASYSCALLFAILURE), about
        // which the standard library panics.
        if cfg!(windows) && name == "connect" && ended.err.contains("10107") {
            assert_eq!(ended.code, Some(101), "{name} {value}: {ended:?}");
            return;
        }
        assert_eq!(ended.code, Some(0), "{name} {value}: {ended:?}");
        // Refused as not permitted, not for some other failure. For a process
        // Windows has an error of its own (ERROR_CHILD_PROCESS_BLOCKED), and
        // macOS 15 tells the worker that the program, which was just run from
        // here, is not there.
        let refused: &[&str] = match name {
            "run" if cfg!(windows) => &["code: 367"],
            "run" => &["PermissionDenied", "NotFound"],
            "read" | "list" | "write" | "connect" => &["PermissionDenied"],
            _ => return,
        };
        let said = String::from_utf8_lossy(&ended.out);
        assert!(
            refused.iter().any(|refusal| said.contains(refusal)),
            "{name} {value}: {said}"
        );
    }

    /// Each is first done here, outside, so that what refuses the worker is
    /// its confinement.
    #[tokio::test]
    async fn the_worker_is_denied_files_the_network_and_processes() {
        let folder = std::env::temp_dir().join(format!("dirac thumbnails {}", std::process::id()));
        std::fs::create_dir_all(&folder).unwrap();
        let file = folder.join("a user's file");
        std::fs::write(&file, b"theirs").unwrap();
        let new = folder.join("new");
        std::fs::write(&new, b"").unwrap();
        std::fs::remove_file(&new).unwrap();
        denied("read", file.to_str().unwrap()).await;
        denied("list", folder.to_str().unwrap()).await;
        denied("write", file.to_str().unwrap()).await;
        denied("write", new.to_str().unwrap()).await;
        assert_eq!(std::fs::read(&file).unwrap(), b"theirs");
        assert!(!new.exists());
        std::fs::remove_dir_all(&folder).unwrap();
        // The user's home, where it can be listed here.
        let home = std::env::home_dir().unwrap();
        std::fs::read_dir(&home).unwrap();
        denied("list", home.to_str().unwrap()).await;

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap().to_string();
        std::net::TcpStream::connect(&address).unwrap();
        denied("connect", &address).await;
        // A homeserver's port, outside this computer.
        denied("connect", "192.0.2.1:443").await;

        let program = if cfg!(windows) {
            "C:\\Windows\\System32\\whoami.exe"
        } else {
            "/usr/bin/true"
        };
        assert!(
            std::process::Command::new(program)
                .stdout(std::process::Stdio::null())
                .status()
                .unwrap()
                .success()
        );
        denied("run", program).await;
        denied("run", super::program().to_str().unwrap()).await;
    }

    #[tokio::test]
    async fn the_worker_is_held_to_its_memory() {
        let ended = probe("memory", "").await;
        let taken: u64 = String::from_utf8_lossy(&ended.out).trim().parse().unwrap();
        assert!(taken <= WORKER_MEMORY, "{taken}");
        // What the decoder may need is there.
        assert!(taken > dirac_thumbnails::MAX_ALLOC, "{taken}");
    }

    #[tokio::test]
    async fn the_worker_is_held_to_its_processor_time() {
        let started = std::time::Instant::now();
        let ended = probe("time", "").await;
        let took = started.elapsed();
        assert_ne!(ended.code, Some(0), "{ended:?}");
        assert!(took.as_secs() >= WORKER_CPU_SECONDS - 1, "{took:?}");
        assert!(took < super::WALL_TIME, "{took:?}");
    }

    /// The services behind the clipboard, the keychain and the windows.
    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn the_worker_is_denied_the_systems_services() {
        for service in [
            "com.apple.pasteboard.1",
            "com.apple.SecurityServer",
            "com.apple.windowserver.active",
            "com.apple.system.opendirectoryd.libinfo",
            "com.apple.coreservices.launchservicesd",
        ] {
            denied("service", service).await;
        }
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn the_worker_is_denied_the_registry_processes_and_windows() {
        denied("registry", "Software").await;
        denied("registry", "Software\\Microsoft\\Windows\\CurrentVersion").await;
        denied("process", &std::process::id().to_string()).await;
        denied("windows", "user32.dll").await;
    }

    /// Of the files open to every app from the store, only Windows' own are
    /// open to the worker.
    #[cfg(windows)]
    #[tokio::test]
    async fn the_worker_is_denied_what_is_open_to_every_container() {
        let file = std::env::temp_dir().join(format!("dirac-open-{}", std::process::id()));
        std::fs::write(&file, b"theirs").unwrap();
        // ALL APPLICATION PACKAGES.
        let granted = std::process::Command::new("icacls")
            .arg(&file)
            .args(["/grant", "*S-1-15-2-1:(R)"])
            .output()
            .unwrap();
        assert!(granted.status.success(), "{granted:?}");
        denied("read", file.to_str().unwrap()).await;
        std::fs::remove_file(&file).unwrap();
    }

    /// What Windows gives a container of its own to write to is gone.
    #[cfg(windows)]
    #[tokio::test]
    async fn the_worker_has_nowhere_of_its_own_to_write() {
        let container = "chat.dirac.thumbnails";
        let folder = std::path::PathBuf::from(std::env::var_os("LOCALAPPDATA").unwrap())
            .join("Packages")
            .join(container);
        for inside in ["new", "AC\\new", "AC\\Temp\\new"] {
            let file = folder.join(inside);
            let ended = probe("write", file.to_str().unwrap()).await;
            assert_eq!(ended.code, Some(0), "{inside}: {ended:?}");
        }
        assert!(!folder.exists());
        denied(
            "registry",
            &format!(
                "Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\\
                 CurrentVersion\\AppContainer\\Storage\\{container}"
            ),
        )
        .await;
    }

    /// Started as any program is, not shut in, it decodes nothing.
    #[cfg(windows)]
    #[test]
    fn a_worker_that_was_not_shut_in_makes_nothing() {
        let ended = std::process::Command::new(super::program())
            .arg(WORKER)
            .stdin(std::process::Stdio::null())
            .output()
            .unwrap();
        assert_eq!(ended.status.code(), Some(exit::NO_SANDBOX), "{ended:?}");
    }
}

/// Pictures damaged in every way a few thousand random changes find: each
/// worker ends by itself, whatever it answers, and the next one works.
#[tokio::test]
async fn damaged_at_random_the_worker_always_ends() {
    let mut whole = vec![jpeg(300, 200), png(300, 200)];
    for format in [image::ImageFormat::Gif, image::ImageFormat::WebP] {
        let mut out = std::io::Cursor::new(Vec::new());
        image::DynamicImage::ImageRgb8(RgbImage::from_fn(300, 200, |x, y| {
            Rgb([(x * 3) as u8, (y * 7) as u8, (x * y) as u8])
        }))
        .write_to(&mut out, format)
        .unwrap();
        whole.push(out.into_inner());
    }
    // A fixed sequence (xorshift), so a failure can be had again.
    let mut state = 0x2545_f491_4f6c_dd1du64;
    let mut random = move |below: usize| {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        (state % below as u64) as usize
    };
    let rounds: usize = std::env::var("DIRAC_THUMBNAIL_ROUNDS")
        .ok()
        .and_then(|rounds| rounds.parse().ok())
        .unwrap_or(40);
    let (mut made, mut refused) = (0, 0);
    for round in 0..rounds {
        let mut picture = whole[round % whole.len()].clone();
        for _ in 0..=random(12) {
            // Past the first bytes, which say what it is.
            let at = 12 + random(picture.len() - 12);
            picture[at] = random(256) as u8;
        }
        if random(4) == 0 {
            picture.truncate(16 + random(picture.len() - 16));
        }
        match in_worker(&worker(), &picture, 100, 100).await {
            Ok((thumbnail, _)) => {
                image::load_from_memory(&thumbnail).unwrap();
                made += 1;
            }
            Err(Refusal::Undecodable(_) | Refusal::Fits) => refused += 1,
            Err(other) => panic!("round {round}: {other:?}"),
        }
    }
    eprintln!("{rounds} damaged pictures: {made} made, {refused} refused");
    in_worker(&worker(), &whole[0], 100, 100).await.unwrap();
}
