//! The thumbnail worker as the server runs it: `dirac-server
//! thumbnail-worker`, a process of its own that shuts itself in (Linux),
//! fed pictures through `dirac_core::prefetch::thumbnail`. With
//! `DIRAC_THUMBNAIL_WORKER` set to the desktop app's program, as that app
//! runs it.

use std::time::{Duration, Instant};

use dirac_core::prefetch::thumbnail::{Refusal, WALL_TIME, in_worker};
use image::{ImageEncoder, Rgb, RgbImage, codecs::jpeg::JpegEncoder, codecs::png::PngEncoder};

/// The program that runs as the worker.
fn program() -> std::ffi::OsString {
    std::env::var_os("DIRAC_THUMBNAIL_WORKER")
        .unwrap_or_else(|| env!("CARGO_BIN_EXE_dirac-server").into())
}

fn worker() -> tokio::process::Command {
    let mut command = tokio::process::Command::new(program());
    command.arg("thumbnail-worker").env_clear();
    command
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
/// bytes (Linux).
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
    let (thumbnail, mime) = in_worker(worker(), &photo, 600, 800).await.unwrap();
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
    let (thumbnail, mime) = in_worker(worker(), &picture, 600, 800).await.unwrap();
    let took = started.elapsed();
    assert_eq!(mime, "image/jpeg");
    let small = image::load_from_memory(&thumbnail).unwrap();
    assert_eq!((small.width(), small.height()), (600, 600));
    let peak = children_peak();
    eprintln!(
        "worker: a 36-megapixel PNG in {took:?}, children's peak memory {} MB",
        peak / (1024 * 1024)
    );
    if cfg!(target_os = "linux") {
        assert!(
            peak < dirac_core::prefetch::thumbnail::WORKER_MEMORY,
            "{peak}"
        );
    }
    assert!(took < WALL_TIME, "{took:?}");
}

#[tokio::test]
async fn a_decompression_bomb_is_refused_from_its_header() {
    for (width, height) in [(100_000, 100_000), (11_000, 11_000), (20_000, 100)] {
        let started = Instant::now();
        let refused = in_worker(worker(), &claimed_png(width, height), 600, 800).await;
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
        match in_worker(worker(), bytes, 600, 800).await {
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
    let missing = tokio::process::Command::new("/nonexistent/thumbnail-worker");
    assert_eq!(
        in_worker(
            missing,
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
        in_worker(worker(), &jpeg(400, 300), 600, 800).await,
        Err(Refusal::Fits)
    );
}

#[cfg(unix)]
#[tokio::test]
async fn a_worker_that_does_not_answer_is_killed_and_gone() {
    // A stand-in that never answers, and says which process it is.
    let pid_file = std::env::temp_dir().join(format!("dirac-stuck-worker-{}", std::process::id()));
    let mut stuck = tokio::process::Command::new("sh");
    stuck.arg("-c").arg(format!(
        "echo $$ > '{}'; exec sleep 600",
        pid_file.display()
    ));
    let started = Instant::now();
    let refused = in_worker(stuck, &jpeg(64, 64), 600, 800).await;
    let took = started.elapsed();
    assert!(matches!(refused, Err(Refusal::Worker(_))), "{refused:?}");
    assert!(
        took >= WALL_TIME && took < WALL_TIME + Duration::from_secs(5),
        "{took:?}"
    );
    let pid = std::fs::read_to_string(&pid_file).unwrap();
    let _ = std::fs::remove_file(&pid_file);
    // Killed and reaped: not even a zombie is left of it.
    assert!(
        !std::path::Path::new(&format!("/proc/{}", pid.trim())).exists(),
        "process {} is still there",
        pid.trim()
    );
}

/// The worker's confinement, as the kernel reports it.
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
        let beyond = memory[0] - dirac_core::prefetch::thumbnail::WORKER_MEMORY;
        assert!(
            beyond.abs_diff(mapped) < 16 * 1024 * 1024,
            "{beyond} beyond the allowance, {mapped} mapped"
        );
        assert!(status.contains("Threads:\t1\n"), "{status}");
        eprintln!("worker: {} MB mapped", mapped / (1024 * 1024));
        let cpu = dirac_core::prefetch::thumbnail::WORKER_CPU_SECONDS.to_string();
        assert_eq!(limit("Max cpu time"), [cpu.as_str(), cpu.as_str()]);
        assert_eq!(limit("Max file size"), ["0", "0"]);
        assert_eq!(fds, ["0", "1", "2"], "only its standard streams");
        assert_eq!(cwd, std::path::Path::new("/"));
    }

    fn probe(name: &str) -> std::process::Output {
        bin()
            .args(["--probe", name])
            .stdin(Stdio::null())
            .output()
            .unwrap()
    }

    #[test]
    fn a_worker_that_opens_a_file_is_killed() {
        let ended = probe("open");
        assert_eq!(
            ended.status.signal(),
            Some(libc::SIGSYS),
            "{:?}",
            ended.status
        );
    }

    #[test]
    fn a_worker_that_opens_a_socket_is_killed() {
        let ended = probe("socket");
        assert_eq!(
            ended.status.signal(),
            Some(libc::SIGSYS),
            "{:?}",
            ended.status
        );
    }

    #[test]
    fn landlock_alone_denies_the_worker_files_and_the_network() {
        let ended = probe("landlock");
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
