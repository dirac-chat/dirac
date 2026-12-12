//! What runs in the worker process.

use std::{
    ffi::OsString,
    io::{Read, Write},
};

use crate::{MAX_INPUT, Refusal, confine, exit, make};

/// What the host's program is started with to run as the worker.
pub const WORKER: &str = "thumbnail-worker";

/// Runs the worker when this program was started as one, with `args` (the
/// program's name first), and says how it ended ([`exit`]); None when it was
/// not. `--probe <test> <value>` tests its confinement instead ([`probe`]). To be called before
/// the program does anything else.
pub fn run_as_worker(args: impl IntoIterator<Item = OsString>) -> Option<i32> {
    let mut args = args.into_iter().skip(1);
    if args.next()? != WORKER {
        return None;
    }
    Some(match args.next() {
        Some(flag) if flag == "--probe" => {
            let name = args.next().unwrap_or_default();
            probe(&name.to_string_lossy(), &args.next().unwrap_or_default())
        }
        _ => work(),
    })
}

/// Reads a request from standard input (the width and the height to fit in,
/// each four bytes, the first the most significant, then the picture to its
/// end), writes the thumbnail's type, a newline and the thumbnail to standard
/// output. How it ends is in [`exit`]. An app that was updated while it ran
/// may start the updated program as its worker: a change to this must keep
/// answering what earlier versions ask.
fn work() -> i32 {
    if let Err(why) = confine::confine() {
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

/// Tests of the confinement, run by this crate's tests: shut in, the worker
/// tries what it must not be able to do. It ends 0 when that was denied and 1
/// when it was allowed (on Linux the attempt itself kills it, SIGSYS):
/// - `read`, `list`, `write`: reads the file `value`, lists the folder, or
///   writes a new file there;
/// - `connect`: connects to the address `value`;
/// - `run`: starts the program `value`;
/// - `memory`: takes memory until it is refused, says how much it got, and
///   ends 0;
/// - `time`: computes until it is ended;
/// - or one of the system's own (`confine::probe`).
fn probe(name: &str, value: &std::ffi::OsStr) -> i32 {
    if name != "landlock"
        && let Err(why) = confine::confine()
    {
        let _ = writeln!(std::io::stderr(), "{why}");
        return exit::NO_SANDBOX;
    }
    if let Some(ended) = confine::probe(name, value) {
        return ended;
    }
    let tried = match name {
        "read" => std::fs::read(value).map(drop),
        "list" => std::fs::read_dir(value).map(drop),
        "write" => std::fs::write(value, b"written from the worker"),
        "connect" => std::net::TcpStream::connect(&*value.to_string_lossy()).map(drop),
        "run" => std::process::Command::new(value).spawn().map(drop),
        "memory" => {
            const PART: usize = 16 * 1024 * 1024;
            let mut taken: Vec<Vec<u8>> = Vec::with_capacity(1024);
            while taken.len() < taken.capacity() {
                let mut part = Vec::new();
                if part.try_reserve_exact(PART).is_err() {
                    break;
                }
                part.resize(PART, 1);
                taken.push(std::hint::black_box(part));
            }
            let got = taken.len() * PART;
            drop(taken);
            println!("{got}");
            return 0;
        }
        "time" => loop {
            std::hint::black_box(0);
        },
        _ => return exit::BAD_REQUEST,
    };
    println!("{name} {value:?}: {tried:?}");
    i32::from(tried.is_ok())
}
