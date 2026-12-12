//! Thumbnails made here, for pictures whose homeserver cannot make one: an
//! encrypted picture sent without a thumbnail. Decoding a picture someone
//! else sent is the riskiest thing the pre-fetch does, so it happens in a
//! worker process of its own, which the host starts
//! (`Service::set_thumbnail_worker`) and which runs [`run_as_worker`]:
//!
//! - only JPEG, PNG, GIF and WebP, told by their first bytes, whatever the
//!   event says;
//! - the dimensions are read from the header first, and a picture larger
//!   than [`MAX_SIDE`] on a side or [`MAX_PIXELS`] in all is not decoded;
//! - the decoder itself is held to the same and to [`MAX_ALLOC`] bytes;
//! - on Linux the worker shuts itself in before it reads anything: it
//!   closes every descriptor but its standard streams, moves to `/`, caps
//!   its address space and processor time, makes sure that it runs on one
//!   thread (the filter holds only that one), gives up gaining privileges, has
//!   Landlock deny it every file and the network where the kernel has
//!   Landlock, and installs a seccomp filter that kills it on any system
//!   call but reading its input, writing its output and managing its
//!   memory. Without the seccomp filter it makes nothing (exit 4): no
//!   picture is decoded unconfined. Landlock is a second wall behind it:
//!   the filter already allows no call that opens a file or a socket. The
//!   backend kills it after [`WALL_TIME`];
//! - other systems have no such confinement yet, so their hosts start no
//!   worker (the desktop app makes thumbnails on Linux only);
//! - of an animation only the first frame is used; EXIF orientation is
//!   applied and the color profile kept.
//!
//! What it makes stays here: nothing is sent to the homeserver and no event
//! is changed.

use std::io::{Cursor, Read, Write};

use image::{
    DynamicImage, ExtendedColorType, ImageDecoder, ImageEncoder, ImageFormat, ImageReader, Limits,
    codecs::{jpeg::JpegEncoder, png::PngEncoder},
    imageops::FilterType,
};

/// The longest side decoded.
pub const MAX_SIDE: u32 = 12_000;
/// The most pixels decoded: 40 megapixels, beyond any phone's camera.
pub const MAX_PIXELS: u64 = 40_000_000;
/// The most the decoder may allocate.
pub const MAX_ALLOC: u64 = 512 * 1024 * 1024;
/// Pictures smaller than this are shown as they are: a thumbnail saves
/// little of them.
pub const GENERATE_FROM: u64 = 256 * 1024;
/// The most a worker is given to read.
pub const MAX_INPUT: usize = 64 * 1024 * 1024;
/// The most a worker may answer: a thumbnail is far smaller.
pub const MAX_OUTPUT: usize = 16 * 1024 * 1024;
/// How long the backend waits for a worker.
pub const WALL_TIME: std::time::Duration = std::time::Duration::from_secs(20);
/// The address space a worker may take beyond what its program and libraries
/// are mapped to when it starts (Linux; the desktop app's are large): the
/// decoder's allowance and room for its own work.
pub const WORKER_MEMORY: u64 = MAX_ALLOC + 256 * 1024 * 1024;
/// The processor time a worker may use (Linux).
pub const WORKER_CPU_SECONDS: u64 = 10;

/// How a worker ends: made one, refused the picture, could not read what it
/// was asked, could not shut itself in, or the picture already fits.
pub mod exit {
    pub const MADE: i32 = 0;
    pub const BAD_REQUEST: i32 = 2;
    pub const REFUSED: i32 = 3;
    pub const NO_SANDBOX: i32 = 4;
    pub const FITS: i32 = 5;
}

/// The formats decoded, told by their first bytes.
pub fn sniff(bytes: &[u8]) -> Option<ImageFormat> {
    if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        Some(ImageFormat::Jpeg)
    } else if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some(ImageFormat::Png)
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some(ImageFormat::Gif)
    } else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some(ImageFormat::WebP)
    } else {
        None
    }
}

/// Why no thumbnail was made.
#[derive(Debug, PartialEq, Eq)]
pub enum Refusal {
    /// Not JPEG, PNG, GIF or WebP.
    Format,
    /// Larger than is decoded.
    TooLarge { width: u32, height: u32 },
    /// More bytes than a worker is given ([`MAX_INPUT`]).
    Oversized { bytes: usize },
    /// Already within the bounds: the picture itself is its thumbnail.
    Fits,
    /// The decoder failed: a damaged or truncated file, or one that would
    /// need more memory than it is given.
    Undecodable(String),
    /// The worker did not answer as it should: stopped, killed or late.
    Worker(String),
    /// No worker could be started this time. Not the picture's doing, so
    /// not remembered of it.
    Unavailable(String),
    /// The worker could not shut itself in, so decoded nothing: none is
    /// started again (`Service::thumbnail_worker_unavailable`).
    Unconfined(String),
}

impl Refusal {
    /// Whether the refusal is of the picture, and so stands for good: no
    /// worker is started for it again.
    pub fn of_the_picture(&self) -> bool {
        !matches!(self, Refusal::Unavailable(_) | Refusal::Unconfined(_))
    }
}

impl std::fmt::Display for Refusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Refusal::Format => f.write_str("not a picture made here"),
            Refusal::TooLarge { width, height } => {
                write!(f, "{width} × {height} is larger than is decoded")
            }
            Refusal::Oversized { bytes } => write!(f, "{bytes} bytes is more than is decoded"),
            Refusal::Fits => f.write_str("already as small as a thumbnail"),
            Refusal::Undecodable(why) => write!(f, "could not be decoded: {why}"),
            Refusal::Worker(why) => write!(f, "the thumbnail worker failed: {why}"),
            Refusal::Unavailable(why) => write!(f, "no thumbnail worker could start: {why}"),
            Refusal::Unconfined(why) => {
                write!(f, "the thumbnail worker cannot run confined: {why}")
            }
        }
    }
}

fn limits() -> Limits {
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_SIDE);
    limits.max_image_height = Some(MAX_SIDE);
    limits.max_alloc = Some(MAX_ALLOC);
    limits
}

/// The dimensions the header gives, without decoding the picture. Read
/// without the decoder's limits, which would refuse a large header as
/// undecodable: reading a header allocates nothing of the picture.
pub fn dimensions(bytes: &[u8]) -> Result<(u32, u32), Refusal> {
    let format = sniff(bytes).ok_or(Refusal::Format)?;
    ImageReader::with_format(Cursor::new(bytes), format)
        .into_dimensions()
        .map_err(|e| Refusal::Undecodable(e.to_string()))
}

/// A thumbnail of `bytes` that fits in `width` × `height`, as the
/// homeserver's `scale` method makes one: JPEG, or PNG where the picture has
/// transparency, with the picture's color profile. A picture already that
/// small is refused ([`Refusal::Fits`]): the original serves better than a
/// copy encoded anew. In this process: call it in a worker
/// ([`worker_main`]).
pub fn make(bytes: &[u8], width: u32, height: u32) -> Result<(Vec<u8>, &'static str), Refusal> {
    make_within(bytes, width, height, limits())
}

fn make_within(
    bytes: &[u8],
    width: u32,
    height: u32,
    limits: Limits,
) -> Result<(Vec<u8>, &'static str), Refusal> {
    let format = sniff(bytes).ok_or(Refusal::Format)?;
    let (w, h) = dimensions(bytes)?;
    if w > MAX_SIDE || h > MAX_SIDE || u64::from(w) * u64::from(h) > MAX_PIXELS {
        return Err(Refusal::TooLarge {
            width: w,
            height: h,
        });
    }
    let undecodable = |e: image::ImageError| Refusal::Undecodable(e.to_string());
    let mut reader = ImageReader::with_format(Cursor::new(bytes), format);
    reader.limits(limits.clone());
    // The decoder of the format, for its orientation and color profile; of
    // an animation it reads the first frame.
    let mut decoder = reader.into_decoder().map_err(undecodable)?;
    let orientation = decoder.orientation().map_err(undecodable)?;
    // As it is shown: turned a quarter, its sides swap.
    let (shown_w, shown_h) = match orientation {
        image::metadata::Orientation::Rotate90
        | image::metadata::Orientation::Rotate270
        | image::metadata::Orientation::Rotate90FlipH
        | image::metadata::Orientation::Rotate270FlipH => (h, w),
        _ => (w, h),
    };
    if shown_w <= width && shown_h <= height {
        return Err(Refusal::Fits);
    }
    // The decoded picture counts against the allowance, as
    // `ImageReader::decode` counts it: no decoder does so itself.
    let mut allowance = limits;
    allowance
        .reserve(decoder.total_bytes())
        .map_err(undecodable)?;
    decoder.set_limits(allowance).map_err(undecodable)?;
    let icc = decoder.icc_profile().ok().flatten();
    let mut picture = DynamicImage::from_decoder(decoder).map_err(undecodable)?;
    picture.apply_orientation(orientation);
    let picture = picture.resize(width.max(1), height.max(1), FilterType::Triangle);
    let mut out = Vec::new();
    let failed = |e: image::ImageError| Refusal::Undecodable(e.to_string());
    if translucent(&picture) {
        let rgba = picture.to_rgba8();
        let mut encoder = PngEncoder::new(&mut out);
        if let Some(icc) = icc {
            let _ = encoder.set_icc_profile(icc);
        }
        encoder
            .write_image(
                rgba.as_raw(),
                rgba.width(),
                rgba.height(),
                ExtendedColorType::Rgba8,
            )
            .map_err(failed)?;
        Ok((out, "image/png"))
    } else {
        let rgb = picture.to_rgb8();
        let mut encoder = JpegEncoder::new_with_quality(&mut out, 80);
        if let Some(icc) = icc {
            let _ = encoder.set_icc_profile(icc);
        }
        encoder
            .write_image(
                rgb.as_raw(),
                rgb.width(),
                rgb.height(),
                ExtendedColorType::Rgb8,
            )
            .map_err(failed)?;
        Ok((out, "image/jpeg"))
    }
}

/// Whether any pixel is less than opaque: a picture with an alpha channel
/// it does not use is a photo or a screenshot, and is made a JPEG.
fn translucent(picture: &DynamicImage) -> bool {
    picture.color().has_alpha() && picture.to_rgba8().pixels().any(|p| p.0[3] < u8::MAX)
}

/// Linux: how the worker shuts itself in.
#[cfg(target_os = "linux")]
mod sandbox {
    use super::{WORKER_CPU_SECONDS, WORKER_MEMORY};

    /// The address space this process has now: 0 where it cannot be told.
    fn mapped() -> u64 {
        let pages = std::fs::read_to_string("/proc/self/statm")
            .ok()
            .and_then(|statm| statm.split(' ').next()?.parse::<u64>().ok())
            .unwrap_or(0);
        // SAFETY: sysconf with a valid name.
        let page = unsafe { libc::sysconf(libc::_SC_PAGESIZE) };
        pages * u64::try_from(page).unwrap_or(0)
    }

    /// An error when this process has a second thread, which a library may
    /// have started before `main`: what shuts this one in would leave that
    /// one free.
    pub(super) fn one_thread() -> Result<(), String> {
        match std::fs::read_dir("/proc/self/task").map(Iterator::count) {
            Ok(1) => Ok(()),
            Ok(threads) => Err(format!("{threads} threads run already")),
            Err(e) => Err(format!("the threads cannot be counted: {e}")),
        }
    }

    /// Closes every descriptor but the standard streams, moves to `/` and
    /// caps what the process may use.
    pub(super) fn settle() {
        let mapped = mapped();
        // SAFETY: close_range only closes this process's descriptors.
        let closed = unsafe { libc::syscall(libc::SYS_close_range, 3u32, u32::MAX, 0u32) };
        if closed != 0 {
            // Kernels before 5.9.
            for fd in 3..4096 {
                // SAFETY: closing a descriptor that is not open is harmless.
                unsafe { libc::close(fd) };
            }
        }
        // SAFETY: a valid, NUL-terminated path.
        unsafe { libc::chdir(c"/".as_ptr()) };
        let cap = |resource, value: u64| {
            let limit = libc::rlimit {
                rlim_cur: value as libc::rlim_t,
                rlim_max: value as libc::rlim_t,
            };
            // SAFETY: setrlimit with a valid resource and a pointer to a
            // live rlimit; it only lowers this process's own limits.
            unsafe { libc::setrlimit(resource, &limit) };
        };
        cap(libc::RLIMIT_AS, mapped + WORKER_MEMORY);
        cap(libc::RLIMIT_CPU, WORKER_CPU_SECONDS);
        // It writes no file and opens none beyond its standard streams.
        cap(libc::RLIMIT_FSIZE, 0);
        // The standard streams and the Landlock ruleset while it is made.
        cap(libc::RLIMIT_NOFILE, 4);
    }

    /// Gives up gaining privileges (by running a setuid program, say): what
    /// Landlock and a seccomp filter need of an unprivileged process.
    pub(super) fn no_new_privileges() -> Result<(), String> {
        // SAFETY: prctl with integer arguments.
        match unsafe { libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) } {
            0 => Ok(()),
            _ => Err(format!("no_new_privs: {}", std::io::Error::last_os_error())),
        }
    }

    /// Has Landlock deny this process every file and, from Landlock's
    /// fourth version, TCP; from the sixth, signals and abstract sockets
    /// outside it. The Landlock version, or None where the kernel has none.
    pub(super) fn landlock() -> Option<i64> {
        const VERSION: u32 = 1;
        // SAFETY: asks the Landlock version; no memory is passed.
        let abi = unsafe {
            libc::syscall(
                libc::SYS_landlock_create_ruleset,
                std::ptr::null::<u8>(),
                0usize,
                VERSION,
            )
        };
        if abi < 1 {
            return None;
        }
        let files: u64 = match abi {
            1 => (1 << 13) - 1,
            2 => (1 << 14) - 1,
            3 | 4 => (1 << 15) - 1,
            _ => (1 << 16) - 1,
        };
        let network: u64 = if abi >= 4 { 0b11 } else { 0 };
        let scoped: u64 = if abi >= 6 { 0b11 } else { 0 };
        let attr = [files, network, scoped];
        let size = match abi {
            1..=3 => 8usize,
            4 | 5 => 16,
            _ => 24,
        };
        // SAFETY: `attr` is live and at least `size` bytes long.
        let ruleset =
            unsafe { libc::syscall(libc::SYS_landlock_create_ruleset, attr.as_ptr(), size, 0u32) };
        if ruleset < 0 {
            return None;
        }
        // No rule: nothing handled is allowed.
        // SAFETY: a descriptor this just made.
        let restricted =
            unsafe { libc::syscall(libc::SYS_landlock_restrict_self, ruleset as i32, 0u32) };
        // SAFETY: the same descriptor, closed once.
        unsafe { libc::close(ruleset as i32) };
        (restricted == 0).then_some(abi)
    }

    #[cfg(target_arch = "x86_64")]
    const ARCH: u32 = 0xC000_003E;
    #[cfg(target_arch = "aarch64")]
    const ARCH: u32 = 0xC000_00B7;

    /// A seccomp filter that kills the process on any system call but
    /// reading standard input, writing standard output and error, managing
    /// memory, and ending.
    #[cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
    pub(super) fn seccomp() -> Result<(), String> {
        use libc::{
            BPF_ABS, BPF_JEQ, BPF_JMP, BPF_K, BPF_LD, BPF_RET, BPF_W, SECCOMP_RET_ALLOW,
            SECCOMP_RET_KILL_PROCESS, sock_filter, sock_fprog,
        };
        let simple = [
            libc::SYS_mmap,
            libc::SYS_munmap,
            libc::SYS_mremap,
            libc::SYS_brk,
            libc::SYS_madvise,
            libc::SYS_mprotect,
            libc::SYS_futex,
            libc::SYS_rt_sigreturn,
            libc::SYS_rt_sigprocmask,
            libc::SYS_rt_sigaction,
            libc::SYS_sigaltstack,
            libc::SYS_clock_gettime,
            libc::SYS_getrandom,
            libc::SYS_sched_yield,
            libc::SYS_close,
            libc::SYS_exit,
            libc::SYS_exit_group,
        ];
        let load = |offset: u32| sock_filter {
            code: (BPF_LD | BPF_W | BPF_ABS) as u16,
            jt: 0,
            jf: 0,
            k: offset,
        };
        let jeq = |value: u32, jt: u8, jf: u8| sock_filter {
            code: (BPF_JMP | BPF_JEQ | BPF_K) as u16,
            jt,
            jf,
            k: value,
        };
        let ret = |value: u32| sock_filter {
            code: (BPF_RET | BPF_K) as u16,
            jt: 0,
            jf: 0,
            k: value,
        };
        // struct seccomp_data: nr at 0, arch at 4, the first argument's low
        // half at 16 (little-endian).
        const NR: u32 = 0;
        const ARCH_AT: u32 = 4;
        const FIRST_ARGUMENT: u32 = 16;
        let n = simple.len();
        // Laid out as: arch check (3), number (1), the simple calls (n),
        // read (3), write (4), kill, allow.
        let at = 4 + n;
        let kill = at + 7;
        let allow = at + 8;
        let mut program = vec![
            load(ARCH_AT),
            jeq(ARCH, 1, 0),
            ret(SECCOMP_RET_KILL_PROCESS),
        ];
        program.push(load(NR));
        for (i, nr) in simple.iter().enumerate() {
            program.push(jeq(*nr as u32, (allow - (4 + i) - 1) as u8, 0));
        }
        // read: standard input only.
        program.push(jeq(libc::SYS_read as u32, 0, 2));
        program.push(load(FIRST_ARGUMENT));
        program.push(jeq(
            0,
            (allow - (at + 2) - 1) as u8,
            (kill - (at + 2) - 1) as u8,
        ));
        // write: standard output and error only.
        program.push(jeq(libc::SYS_write as u32, 0, 3));
        program.push(load(FIRST_ARGUMENT));
        program.push(jeq(1, (allow - (at + 5) - 1) as u8, 0));
        program.push(jeq(
            2,
            (allow - (at + 6) - 1) as u8,
            (kill - (at + 6) - 1) as u8,
        ));
        program.push(ret(SECCOMP_RET_KILL_PROCESS));
        program.push(ret(SECCOMP_RET_ALLOW));
        debug_assert_eq!(program.len(), allow + 1);
        let filter = sock_fprog {
            len: program.len() as u16,
            filter: program.as_mut_ptr(),
        };
        // SAFETY: `filter` points to `program`, which is live; the kernel
        // copies it. Set with prctl, which container profiles allow where
        // they may not allow seccomp(2).
        let set = unsafe {
            libc::prctl(
                libc::PR_SET_SECCOMP,
                libc::SECCOMP_MODE_FILTER,
                &filter as *const sock_fprog,
                0,
                0,
            )
        };
        match set {
            0 => Ok(()),
            _ => Err(format!("seccomp: {}", std::io::Error::last_os_error())),
        }
    }

    #[cfg(not(any(target_arch = "x86_64", target_arch = "aarch64")))]
    pub(super) fn seccomp() -> Result<(), String> {
        Err("no seccomp filter for this processor".to_owned())
    }
}

/// Shuts this process in before anything is read ([`sandbox`]): an error
/// where it cannot be, and then nothing is decoded.
#[cfg(target_os = "linux")]
fn confine() -> Result<(), String> {
    sandbox::one_thread()?;
    sandbox::settle();
    sandbox::no_new_privileges()?;
    sandbox::landlock();
    sandbox::seccomp()
}

#[cfg(not(target_os = "linux"))]
fn confine() -> Result<(), String> {
    Err("no confinement on this system".to_owned())
}

/// What the host's program is started with to run as the worker.
pub const WORKER: &str = "thumbnail-worker";

/// Runs the worker when this program was started as one, with `args` (the
/// program's name first), and says how it ended ([`exit`]); None when it was
/// not. `--probe <test>` tests its confinement instead. To be called before
/// the program does anything else.
pub fn run_as_worker(args: impl IntoIterator<Item = std::ffi::OsString>) -> Option<i32> {
    let mut args = args.into_iter().skip(1);
    if args.next()? != WORKER {
        return None;
    }
    let probe = args.next().filter(|flag| flag == "--probe").map(|_| {
        args.next()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned()
    });
    Some(worker_main(probe.as_deref()))
}

/// The worker: reads a request from standard input, writes the thumbnail's
/// type, a newline and the thumbnail to standard output. How it ends is in
/// [`exit`]. What the host's program runs when started as the thumbnail
/// worker; `probe` names a test of its confinement instead
/// (`worker_probe`).
fn worker_main(probe: Option<&str>) -> i32 {
    if let Some(probe) = probe {
        return worker_probe(probe);
    }
    if let Err(why) = confine() {
        let _ = writeln!(std::io::stderr(), "{why}");
        return exit::NO_SANDBOX;
    }
    let mut header = [0u8; 8];
    let mut stdin = std::io::stdin().lock();
    if stdin.read_exact(&mut header).is_err() {
        return exit::BAD_REQUEST;
    }
    let mut input = Vec::new();
    if stdin
        .take(MAX_INPUT as u64)
        .read_to_end(&mut input)
        .is_err()
    {
        return exit::BAD_REQUEST;
    }
    let width = u32::from_be_bytes(header[0..4].try_into().unwrap());
    let height = u32::from_be_bytes(header[4..8].try_into().unwrap());
    match make(&input, width, height) {
        Ok((thumbnail, mime)) => {
            let mut out = std::io::stdout().lock();
            if out.write_all(mime.as_bytes()).is_err()
                || out.write_all(b"\n").is_err()
                || out.write_all(&thumbnail).is_err()
                || out.flush().is_err()
            {
                return exit::BAD_REQUEST;
            }
            exit::MADE
        }
        Err(Refusal::Fits) => exit::FITS,
        Err(refusal) => {
            let _ = writeln!(std::io::stderr(), "{refusal}");
            exit::REFUSED
        }
    }
}

/// Tests of the worker's confinement, run by the host's tests:
/// - `open`, `socket`: shut in, it opens a file or a socket, which kills
///   it (SIGSYS); it ends 1 if it was not killed;
/// - `landlock`: with Landlock alone, it lists `/` and connects to a local
///   port; it ends 0 when both are denied, 1 when either is allowed, 5
///   where the kernel has no Landlock.
fn worker_probe(probe: &str) -> i32 {
    #[cfg(target_os = "linux")]
    {
        match probe {
            "open" | "socket" => {
                if confine().is_err() {
                    return exit::NO_SANDBOX;
                }
                if probe == "open" {
                    let _ = std::fs::File::open("/etc/hostname");
                } else {
                    let _ = std::net::TcpStream::connect(("127.0.0.1", 9));
                }
                1
            }
            "landlock" => {
                sandbox::settle();
                if sandbox::no_new_privileges().is_err() {
                    return exit::NO_SANDBOX;
                }
                let Some(abi) = sandbox::landlock() else {
                    return 5;
                };
                let listed = std::fs::read_dir("/").is_ok();
                // Refused by Landlock, not by the port: nothing listens on
                // the discard port, so an allowed connect is refused by the
                // kernel with another error.
                let connected = abi >= 4
                    && std::net::TcpStream::connect(("127.0.0.1", 9))
                        .err()
                        .is_none_or(|e| e.kind() != std::io::ErrorKind::PermissionDenied);
                println!("landlock {abi} listed {listed} connected {connected}");
                i32::from(listed || connected)
            }
            _ => exit::BAD_REQUEST,
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = probe;
        exit::NO_SANDBOX
    }
}

/// A thumbnail made by a worker started with `worker`: the thumbnail and
/// its type. The picture is streamed to it, its answers are read as they
/// come and capped, and it is killed and reaped when it takes longer than
/// [`WALL_TIME`] or answers more than [`MAX_OUTPUT`]; also killed when this
/// is dropped.
pub async fn in_worker(
    mut worker: tokio::process::Command,
    bytes: &[u8],
    width: u32,
    height: u32,
) -> Result<(Vec<u8>, String), Refusal> {
    use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
    if bytes.len() > MAX_INPUT {
        return Err(Refusal::Oversized { bytes: bytes.len() });
    }
    // Refused before a process is started for it.
    sniff(bytes).ok_or(Refusal::Format)?;
    let mut child = worker
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| Refusal::Unavailable(e.to_string()))?;
    let mut stdin = child.stdin.take().expect("piped");
    let mut stdout = child.stdout.take().expect("piped");
    let mut stderr = child.stderr.take().expect("piped");
    let mut header = [0u8; 8];
    header[..4].copy_from_slice(&width.to_be_bytes());
    header[4..].copy_from_slice(&height.to_be_bytes());
    let write = async {
        // A worker that stops reading (it refused, or died) closes the
        // pipe: how it ends says why.
        if stdin.write_all(&header).await.is_ok() {
            let _ = stdin.write_all(bytes).await;
        }
        drop(stdin);
    };
    /// Reads `from` to its end, keeping at most `cap` bytes, and whether
    /// it sent more: then it stops at once when `stop`, or reads on
    /// without keeping, so the worker never waits on a full pipe.
    async fn capped(
        from: &mut (impl AsyncRead + Unpin),
        cap: usize,
        stop: bool,
    ) -> (Vec<u8>, bool) {
        let mut kept = Vec::new();
        let mut over = false;
        let mut chunk = vec![0u8; 64 * 1024];
        loop {
            match from.read(&mut chunk).await {
                Ok(0) | Err(_) => return (kept, over),
                Ok(n) if over || kept.len() + n > cap => {
                    over = true;
                    if stop {
                        return (kept, true);
                    }
                }
                Ok(n) => kept.extend_from_slice(&chunk[..n]),
            }
        }
    }
    let deadline = tokio::time::Instant::now() + WALL_TIME;
    // Both streams at once: a worker filling one pipe while the other is
    // waited on would stall.
    let talked = tokio::time::timeout_at(deadline, async {
        let out = async {
            let out = capped(&mut stdout, MAX_OUTPUT, true).await;
            // Killed at once: it would otherwise wait on the pipe no one
            // reads, holding its error stream open.
            if out.1 {
                let _ = child.start_kill();
            }
            out
        };
        let (_, out, err) = tokio::join!(write, out, capped(&mut stderr, 4096, false));
        (out, err)
    })
    .await;
    let ended = match talked {
        Ok(((out, false), (err, _))) => tokio::time::timeout_at(deadline, child.wait())
            .await
            .map(|status| (status, out, err)),
        Ok(((_, true), _)) => {
            kill(&mut child).await;
            return Err(Refusal::Worker(format!(
                "answered more than {MAX_OUTPUT} bytes"
            )));
        }
        Err(late) => Err(late),
    };
    let Ok((status, out, err)) = ended else {
        kill(&mut child).await;
        return Err(Refusal::Worker(format!("no answer in {WALL_TIME:?}")));
    };
    let status = status.map_err(|e| Refusal::Worker(e.to_string()))?;
    let said = String::from_utf8_lossy(&err).trim().to_owned();
    match status.code() {
        Some(exit::MADE) => {
            let split = out
                .iter()
                .position(|b| *b == b'\n')
                .ok_or_else(|| Refusal::Worker("no type".to_owned()))?;
            let mime = String::from_utf8_lossy(&out[..split]).into_owned();
            if mime != "image/jpeg" && mime != "image/png" {
                return Err(Refusal::Worker(format!("an odd type {mime:?}")));
            }
            Ok((out[split + 1..].to_vec(), mime))
        }
        Some(exit::REFUSED) => Err(Refusal::Undecodable(said)),
        Some(exit::FITS) => Err(Refusal::Fits),
        Some(exit::NO_SANDBOX) => Err(Refusal::Unconfined(said)),
        _ => Err(Refusal::Worker(format!("{status} {said}"))),
    }
}

/// Kills a worker and waits for it to end, so no process is left of it.
async fn kill(child: &mut tokio::process::Child) {
    let _ = child.start_kill();
    let _ = child.wait().await;
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use image::{Delay, Frame, Rgb, RgbImage, Rgba, RgbaImage, codecs::gif::GifEncoder};

    pub(crate) fn jpeg(width: u32, height: u32) -> Vec<u8> {
        let picture = RgbImage::from_fn(width, height, |x, y| {
            Rgb([(x * 7) as u8, (y * 5) as u8, ((x + y) * 3) as u8])
        });
        let mut out = Vec::new();
        JpegEncoder::new_with_quality(&mut out, 85)
            .encode_image(&picture)
            .unwrap();
        out
    }

    fn png_of(picture: &RgbaImage) -> Vec<u8> {
        let mut out = Vec::new();
        PngEncoder::new(&mut out)
            .write_image(
                picture.as_raw(),
                picture.width(),
                picture.height(),
                image::ExtendedColorType::Rgba8,
            )
            .unwrap();
        out
    }

    fn decoded(bytes: &[u8]) -> DynamicImage {
        image::load_from_memory(bytes).unwrap()
    }

    #[test]
    fn a_large_photo_becomes_a_small_jpeg() {
        let started = std::time::Instant::now();
        let (thumbnail, mime) = make(&jpeg(4000, 3000), 600, 800).unwrap();
        let took = started.elapsed();
        assert_eq!(mime, "image/jpeg");
        let small = decoded(&thumbnail);
        assert_eq!((small.width(), small.height()), (600, 450));
        assert!(thumbnail.len() < 200 * 1024, "{}", thumbnail.len());
        eprintln!("a 12-megapixel JPEG made into a thumbnail in {took:?}");
    }

    #[test]
    fn transparency_is_kept_as_png() {
        let picture = RgbaImage::from_fn(300, 200, |x, _| Rgba([200, 10, 10, (x % 256) as u8]));
        let (thumbnail, mime) = make(&png_of(&picture), 150, 150).unwrap();
        assert_eq!(mime, "image/png");
        let small = decoded(&thumbnail);
        assert_eq!((small.width(), small.height()), (150, 100));
        assert!(small.color().has_alpha());
    }

    #[test]
    fn only_four_formats_are_decoded() {
        assert_eq!(make(b"BM not a bitmap", 10, 10), Err(Refusal::Format));
        assert_eq!(make(b"<svg xmlns=", 10, 10), Err(Refusal::Format));
        let mut tiff = b"II*\0".to_vec();
        tiff.extend_from_slice(&[0; 64]);
        assert_eq!(make(&tiff, 10, 10), Err(Refusal::Format));
        assert_eq!(make(&[], 10, 10), Err(Refusal::Format));
    }

    /// A PNG whose header claims `width` × `height` and whose data is a few
    /// bytes of a stream that would inflate to all of it.
    fn bomb(width: u32, height: u32) -> Vec<u8> {
        fn chunk(out: &mut Vec<u8>, kind: &[u8], data: &[u8]) {
            out.extend_from_slice(&(data.len() as u32).to_be_bytes());
            let mut body = kind.to_vec();
            body.extend_from_slice(data);
            out.extend_from_slice(&body);
            let mut c = 0xffff_ffffu32;
            for b in &body {
                c ^= u32::from(*b);
                for _ in 0..8 {
                    c = if c & 1 != 0 {
                        0xedb8_8320 ^ (c >> 1)
                    } else {
                        c >> 1
                    };
                }
            }
            out.extend_from_slice(&(!c).to_be_bytes());
        }
        let mut out = b"\x89PNG\r\n\x1a\n".to_vec();
        let mut header = Vec::new();
        header.extend_from_slice(&width.to_be_bytes());
        header.extend_from_slice(&height.to_be_bytes());
        header.extend_from_slice(&[8, 2, 0, 0, 0]);
        chunk(&mut out, b"IHDR", &header);
        // zlib, one fixed-Huffman block of zeros: far smaller than what it
        // claims.
        chunk(
            &mut out,
            b"IDAT",
            &[0x78, 0x9c, 0x63, 0x60, 0x18, 0x05, 0x00, 0x00],
        );
        chunk(&mut out, b"IEND", &[]);
        out
    }

    #[test]
    fn a_decompression_bomb_is_refused_from_its_header() {
        // 100 000 × 100 000: 30 GB once decoded, a few dozen bytes sent.
        let started = std::time::Instant::now();
        assert!(matches!(
            make(&bomb(100_000, 100_000), 600, 800),
            Err(Refusal::TooLarge {
                width: 100_000,
                height: 100_000
            })
        ));
        // Under the side limit, over the pixel limit.
        assert!(matches!(
            make(&bomb(10_000, 10_000), 600, 800),
            Err(Refusal::TooLarge { .. })
        ));
        assert!(started.elapsed() < std::time::Duration::from_millis(100));
    }

    #[test]
    fn a_truncated_file_is_refused() {
        let whole = jpeg(800, 600);
        for cut in [10, 200, whole.len() / 2] {
            // A JPEG cut short may decode with its missing part grey, or
            // fail: never panic, never hang.
            let _ = make(&whole[..cut], 300, 300);
        }
        let mut picture = png_of(&RgbaImage::from_pixel(400, 300, Rgba([1, 2, 3, 255])));
        picture.truncate(picture.len() / 2);
        assert!(matches!(
            make(&picture, 300, 300),
            Err(Refusal::Undecodable(_))
        ));
    }

    #[test]
    fn of_an_animated_gif_the_first_frame() {
        let mut out = Vec::new();
        {
            let mut encoder = GifEncoder::new(&mut out);
            for color in [[255u8, 0, 0, 255], [0, 0, 255, 255]] {
                let frame = Frame::from_parts(
                    RgbaImage::from_pixel(40, 30, Rgba(color)),
                    0,
                    0,
                    Delay::from_numer_denom_ms(100, 1),
                );
                encoder.encode_frame(frame).unwrap();
            }
        }
        let (thumbnail, _) = make(&out, 20, 20).unwrap();
        let small = decoded(&thumbnail).to_rgb8();
        assert_eq!((small.width(), small.height()), (20, 15));
        let Rgb([r, _, b]) = *small.get_pixel(10, 7);
        assert!(r > 200 && b < 60, "the first frame is red: {r} {b}");
    }

    /// `jpeg` with an EXIF segment that says to turn it a quarter clockwise
    /// (orientation 6).
    fn turned_jpeg(width: u32, height: u32) -> Vec<u8> {
        let plain = jpeg(width, height);
        // APP1 "Exif\0\0", a little-endian TIFF header and one IFD entry:
        // tag 0x0112 (orientation), type SHORT, count 1, value 6.
        let mut exif = b"Exif\0\0II*\0\x08\0\0\0".to_vec();
        exif.extend_from_slice(&1u16.to_le_bytes());
        exif.extend_from_slice(&0x0112u16.to_le_bytes());
        exif.extend_from_slice(&3u16.to_le_bytes());
        exif.extend_from_slice(&1u32.to_le_bytes());
        exif.extend_from_slice(&6u32.to_le_bytes());
        exif.extend_from_slice(&0u32.to_le_bytes());
        let mut out = plain[..2].to_vec();
        out.extend_from_slice(&[0xff, 0xe1]);
        out.extend_from_slice(&((exif.len() + 2) as u16).to_be_bytes());
        out.extend_from_slice(&exif);
        out.extend_from_slice(&plain[2..]);
        out
    }

    #[test]
    fn exif_orientation_is_applied() {
        let (thumbnail, _) = make(&turned_jpeg(80, 40), 20, 20).unwrap();
        let small = decoded(&thumbnail);
        assert_eq!((small.width(), small.height()), (10, 20));
    }

    #[test]
    fn a_picture_that_already_fits_is_not_made_anew() {
        assert_eq!(make(&jpeg(500, 700), 600, 800), Err(Refusal::Fits));
        assert_eq!(make(&jpeg(600, 800), 600, 800), Err(Refusal::Fits));
        // 700 wide as stored, 500 wide as shown.
        assert_eq!(make(&turned_jpeg(700, 500), 600, 800), Err(Refusal::Fits));
        assert!(make(&jpeg(700, 500), 600, 800).is_ok());
    }

    #[test]
    fn an_opaque_picture_with_an_alpha_channel_becomes_a_jpeg() {
        let screenshot = RgbaImage::from_fn(900, 600, |x, y| {
            Rgba([(x % 256) as u8, (y % 256) as u8, 40, 255])
        });
        let (thumbnail, mime) = make(&png_of(&screenshot), 300, 300).unwrap();
        assert_eq!(mime, "image/jpeg");
        assert_eq!(sniff(&thumbnail), Some(ImageFormat::Jpeg));
    }

    /// A made-up color profile: what is kept is the bytes.
    const PROFILE: &[u8] = b"a color profile made up for this test, long enough to be one chunk";

    fn icc_of(bytes: &[u8]) -> Option<Vec<u8>> {
        let format = sniff(bytes).unwrap();
        ImageReader::with_format(Cursor::new(bytes), format)
            .into_decoder()
            .unwrap()
            .icc_profile()
            .unwrap()
    }

    #[test]
    fn the_color_profile_is_kept() {
        let picture =
            RgbImage::from_fn(900, 600, |x, y| Rgb([(x % 256) as u8, (y % 256) as u8, 9]));
        let mut photo = Vec::new();
        let mut encoder = JpegEncoder::new_with_quality(&mut photo, 85);
        encoder.set_icc_profile(PROFILE.to_vec()).unwrap();
        encoder
            .write_image(picture.as_raw(), 900, 600, ExtendedColorType::Rgb8)
            .unwrap();
        assert_eq!(icc_of(&photo).as_deref(), Some(PROFILE));
        let (thumbnail, mime) = make(&photo, 300, 300).unwrap();
        assert_eq!(mime, "image/jpeg");
        assert_eq!(icc_of(&thumbnail).as_deref(), Some(PROFILE));

        let clear = RgbaImage::from_fn(900, 600, |x, _| Rgba([1, 2, 3, (x % 256) as u8]));
        let mut drawing = Vec::new();
        let mut encoder = PngEncoder::new(&mut drawing);
        encoder.set_icc_profile(PROFILE.to_vec()).unwrap();
        encoder
            .write_image(clear.as_raw(), 900, 600, ExtendedColorType::Rgba8)
            .unwrap();
        let (thumbnail, mime) = make(&drawing, 300, 300).unwrap();
        assert_eq!(mime, "image/png");
        assert_eq!(icc_of(&thumbnail).as_deref(), Some(PROFILE));
    }

    #[test]
    fn the_decoder_is_held_to_its_allowance() {
        // Within the header's bounds, over a small allowance once decoded
        // (4 MB, and 3 MB).
        let picture = png_of(&RgbaImage::from_fn(1000, 1000, |x, y| {
            Rgba([x as u8, y as u8, 7, (x % 200) as u8])
        }));
        let mut small = limits();
        small.max_alloc = Some(1024 * 1024);
        assert!(matches!(
            make_within(&picture, 100, 100, small),
            Err(Refusal::Undecodable(_))
        ));
        assert!(make(&picture, 100, 100).is_ok());
        let mut small = limits();
        small.max_alloc = Some(1024 * 1024);
        assert!(matches!(
            make_within(&jpeg(1000, 1000), 100, 100, small),
            Err(Refusal::Undecodable(_))
        ));
        assert!(make(&jpeg(1000, 1000), 100, 100).is_ok());
    }

    /// A stand-in worker: a shell script given the request.
    #[cfg(unix)]
    fn stand_in(script: &str) -> tokio::process::Command {
        let mut command = tokio::process::Command::new("sh");
        command.arg("-c").arg(script);
        command
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn more_than_a_worker_reads_is_refused_before_one_starts() {
        let mut huge = vec![0u8; MAX_INPUT + 1];
        huge[..3].copy_from_slice(&[0xff, 0xd8, 0xff]);
        let nowhere = tokio::process::Command::new("/nonexistent/thumbnail-worker");
        assert_eq!(
            in_worker(nowhere, &huge, 600, 800).await,
            Err(Refusal::Oversized {
                bytes: MAX_INPUT + 1
            })
        );
        // The same program with a picture it may read: it is started, and
        // cannot be.
        let nowhere = tokio::process::Command::new("/nonexistent/thumbnail-worker");
        assert!(matches!(
            in_worker(nowhere, &jpeg(10, 10), 600, 800).await,
            Err(Refusal::Unavailable(_))
        ));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_worker_that_cannot_shut_itself_in_is_unavailable() {
        let worker = stand_in("cat >/dev/null; echo 'seccomp: not allowed' >&2; exit 4");
        let refused = in_worker(worker, &jpeg(10, 10), 600, 800)
            .await
            .unwrap_err();
        assert_eq!(refused, Refusal::Unconfined("seccomp: not allowed".into()));
        assert!(!refused.of_the_picture());
        let worker = stand_in("cat >/dev/null; exit 3");
        assert!(
            in_worker(worker, &jpeg(10, 10), 600, 800)
                .await
                .unwrap_err()
                .of_the_picture()
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_worker_that_answers_too_much_is_killed() {
        let worker =
            stand_in("cat >/dev/null; printf 'image/jpeg\n'; exec head -c 20000000 /dev/zero");
        let refused = in_worker(worker, &jpeg(10, 10), 600, 800).await;
        assert!(
            matches!(&refused, Err(Refusal::Worker(why)) if why.contains("more than")),
            "{refused:?}"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_worker_that_says_much_on_its_error_stream_is_not_stalled() {
        // More than a pipe holds, written before its answer.
        let worker =
            stand_in("cat >/dev/null; head -c 300000 /dev/zero >&2; printf 'image/png\nmade'");
        let started = std::time::Instant::now();
        let made = in_worker(worker, &jpeg(10, 10), 600, 800).await;
        assert_eq!(made, Ok((b"made".to_vec(), "image/png".to_owned())));
        assert!(started.elapsed() < std::time::Duration::from_secs(5));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn the_worker_is_given_the_bounds_then_the_picture() {
        let picture = jpeg(10, 10);
        let worker = stand_in("printf 'image/png\n'; cat");
        let (echoed, _) = in_worker(worker, &picture, 600, 800).await.unwrap();
        assert_eq!(&echoed[..4], &600u32.to_be_bytes());
        assert_eq!(&echoed[4..8], &800u32.to_be_bytes());
        assert_eq!(&echoed[8..], &picture[..]);
    }
}
