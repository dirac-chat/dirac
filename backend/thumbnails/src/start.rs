//! Starting a worker and talking to it. The picture is streamed to it, its
//! answers are read as they come and capped, and it is ended when it takes
//! too long or says too much, and with whoever waits for it.

use std::{ffi::OsString, path::PathBuf};

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

use crate::{MAX_INPUT, MAX_OUTPUT, Refusal, WALL_TIME, exit, sniff};

#[cfg(unix)]
mod unix;
#[cfg(windows)]
mod windows;

#[cfg(unix)]
use unix as system;
#[cfg(windows)]
use windows as system;
#[cfg(windows)]
pub use windows::run_as_relay;

/// What starts a worker: a program that runs [`crate::run_as_worker`], and
/// its arguments ([`crate::WORKER`] the first). It gets nothing of this
/// process's environment but what it needs to start.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Worker {
    program: PathBuf,
    args: Vec<OsString>,
    /// See [`Worker::started_by`].
    #[cfg(windows)]
    relay: Option<PathBuf>,
}

impl Worker {
    pub fn new(
        program: impl Into<PathBuf>,
        args: impl IntoIterator<Item = impl Into<OsString>>,
    ) -> Self {
        Self {
            program: program.into(),
            args: args.into_iter().map(Into::into).collect(),
            #[cfg(windows)]
            relay: None,
        }
    }

    /// Has the program `relay` (`src/relay.rs`) start the worker, outside the
    /// package this process runs from: Windows gives whatever a packaged app
    /// starts itself the right to the package's data, and a worker refuses to
    /// run with any right. It must not lie in the package's own folder:
    /// Windows takes every program there for a part of the package.
    #[cfg(windows)]
    pub fn started_by(mut self, relay: impl Into<PathBuf>) -> Self {
        self.relay = Some(relay.into());
        self
    }
}

/// A worker that was started, with its three streams. Dropped, it is killed.
struct Running {
    stdin: Box<dyn AsyncWrite + Send + Unpin>,
    stdout: Box<dyn AsyncRead + Send + Unpin>,
    stderr: Box<dyn AsyncRead + Send + Unpin>,
    process: system::Process,
}

/// How a worker ended, and what it said.
#[derive(Debug)]
pub struct Ended {
    /// Its exit code; None where a signal ended it.
    pub code: Option<i32>,
    /// How it ended, in words.
    pub how: String,
    pub out: Vec<u8>,
    pub err: String,
}

/// A thumbnail made by `worker`, which fits in `width` × `height`: the
/// thumbnail and its type. The worker is ended when it takes longer than
/// [`WALL_TIME`] or answers more than [`MAX_OUTPUT`], and when this is
/// dropped.
pub async fn in_worker(
    worker: &Worker,
    bytes: &[u8],
    width: u32,
    height: u32,
) -> Result<(Vec<u8>, String), Refusal> {
    in_worker_within(worker, bytes, width, height, WALL_TIME).await
}

/// Like [`in_worker`], with a custom wall-time deadline (used by tests to
/// exercise hung-worker termination without waiting [`WALL_TIME`]).
pub async fn in_worker_within(
    worker: &Worker,
    bytes: &[u8],
    width: u32,
    height: u32,
    wall: std::time::Duration,
) -> Result<(Vec<u8>, String), Refusal> {
    if bytes.len() > MAX_INPUT {
        return Err(Refusal::Oversized { bytes: bytes.len() });
    }
    // Refused before a process is started for it.
    sniff(bytes).ok_or(Refusal::Format)?;
    let mut header = [0u8; 8];
    header[..4].copy_from_slice(&width.to_be_bytes());
    header[4..].copy_from_slice(&height.to_be_bytes());
    let Ended {
        code,
        how,
        out,
        err,
    } = run_within(worker, &[&header, bytes], wall).await?;
    match code {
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
        Some(exit::REFUSED) => Err(Refusal::Undecodable(err)),
        Some(exit::FITS) => Err(Refusal::Fits),
        Some(exit::NO_SANDBOX) => Err(Refusal::Unconfined(err)),
        Some(exit::NOT_STARTED) => Err(Refusal::Unavailable(err)),
        _ if system::never_began(code) => Err(Refusal::Unconfined(format!("{how} {err}"))),
        _ => Err(Refusal::Worker(format!("{how} {err}"))),
    }
}

/// Runs `worker` to its end, with `input` as its standard input.
pub async fn run(worker: &Worker, input: &[&[u8]]) -> Result<Ended, Refusal> {
    run_within(worker, input, WALL_TIME).await
}

async fn run_within(
    worker: &Worker,
    input: &[&[u8]],
    wall: std::time::Duration,
) -> Result<Ended, Refusal> {
    let Running {
        mut stdin,
        mut stdout,
        mut stderr,
        mut process,
    } = system::start(worker).await?;
    let write = async {
        for part in input {
            // A worker that stops reading (it refused, or died) closes the
            // pipe: how it ends says why.
            if stdin.write_all(part).await.is_err() {
                break;
            }
        }
        let _ = stdin.flush().await;
        drop(stdin);
    };
    let deadline = tokio::time::Instant::now() + wall;
    // Both streams at once: a worker filling one pipe while the other is
    // waited on would stall.
    let talked = tokio::time::timeout_at(deadline, async {
        let out = async {
            let out = capped(&mut stdout, MAX_OUTPUT, true).await;
            // Killed at once: it would otherwise wait on the pipe no one
            // reads, holding its error stream open.
            if out.1 {
                process.kill();
            }
            out
        };
        let (_, out, err) = tokio::join!(write, out, capped(&mut stderr, 4096, false));
        (out, err)
    })
    .await;
    let ended = match talked {
        Ok(((out, false), (err, _))) => tokio::time::timeout_at(deadline, process.ended())
            .await
            .map(|ended| (ended, out, err)),
        Ok(((_, true), _)) => {
            process.kill();
            let _ = process.ended().await;
            return Err(Refusal::Worker(format!(
                "answered more than {MAX_OUTPUT} bytes"
            )));
        }
        Err(late) => Err(late),
    };
    let Ok((ended, out, err)) = ended else {
        // Waited for too, so no process is left of it.
        process.kill();
        let _ = process.ended().await;
        return Err(Refusal::Worker(format!("no answer in {wall:?}")));
    };
    let (code, how) = ended.map_err(|e| Refusal::Worker(e.to_string()))?;
    Ok(Ended {
        code,
        how,
        out,
        err: String::from_utf8_lossy(&err).trim().to_owned(),
    })
}

/// Reads `from` to its end, keeping at most `cap` bytes, and whether
/// it sent more: then it stops at once when `stop`, or reads on
/// without keeping, so the worker never waits on a full pipe.
async fn capped(from: &mut (impl AsyncRead + Unpin), cap: usize, stop: bool) -> (Vec<u8>, bool) {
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

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    /// What begins as a JPEG does: a stand-in looks no further.
    fn jpeg(_width: u32, _height: u32) -> Vec<u8> {
        [&[0xff, 0xd8, 0xff][..], &[7; 500]].concat()
    }

    /// A stand-in worker: a shell script given the request.
    fn stand_in(script: &str) -> Worker {
        Worker::new("/bin/sh", ["-c", script])
    }

    #[tokio::test]
    async fn a_worker_is_given_nothing_of_the_environment() {
        // This process has an environment (cargo's, at least).
        assert!(std::env::vars_os().next().is_some());
        let printed = run(&Worker::new("/usr/bin/env", [""; 0]), &[])
            .await
            .unwrap();
        assert_eq!(printed.code, Some(0), "{printed:?}");
        let printed = String::from_utf8_lossy(&printed.out).into_owned();
        assert!(
            printed
                .lines()
                .all(|line| line.starts_with("LD_LIBRARY_PATH=")),
            "{printed}"
        );
    }

    #[tokio::test]
    async fn more_than_a_worker_reads_is_refused_before_one_starts() {
        let mut huge = vec![0u8; MAX_INPUT + 1];
        huge[..3].copy_from_slice(&[0xff, 0xd8, 0xff]);
        let nowhere = Worker::new("/nonexistent/thumbnail-worker", [crate::WORKER]);
        assert_eq!(
            in_worker(&nowhere, &huge, 600, 800).await,
            Err(Refusal::Oversized {
                bytes: MAX_INPUT + 1
            })
        );
        // The same program with a picture it may read: it is started, and
        // cannot be.
        let nowhere = Worker::new("/nonexistent/thumbnail-worker", [crate::WORKER]);
        assert!(matches!(
            in_worker(&nowhere, &jpeg(10, 10), 600, 800).await,
            Err(Refusal::Unavailable(_))
        ));
    }

    #[tokio::test]
    async fn a_worker_that_cannot_shut_itself_in_is_unavailable() {
        let worker = stand_in("cat >/dev/null; echo 'seccomp: not allowed' >&2; exit 4");
        let refused = in_worker(&worker, &jpeg(10, 10), 600, 800)
            .await
            .unwrap_err();
        assert_eq!(refused, Refusal::Unconfined("seccomp: not allowed".into()));
        assert!(!refused.of_the_picture());
        let worker = stand_in("cat >/dev/null; exit 3");
        assert!(
            in_worker(&worker, &jpeg(10, 10), 600, 800)
                .await
                .unwrap_err()
                .of_the_picture()
        );
    }

    #[tokio::test]
    async fn a_worker_that_answers_too_much_is_killed() {
        let worker =
            stand_in("cat >/dev/null; printf 'image/jpeg\n'; exec head -c 20000000 /dev/zero");
        let refused = in_worker(&worker, &jpeg(10, 10), 600, 800).await;
        assert!(
            matches!(&refused, Err(Refusal::Worker(why)) if why.contains("more than")),
            "{refused:?}"
        );
    }

    #[tokio::test]
    async fn a_worker_that_says_much_on_its_error_stream_is_not_stalled() {
        // More than a pipe holds, written before its answer.
        let worker =
            stand_in("cat >/dev/null; head -c 300000 /dev/zero >&2; printf 'image/png\nmade'");
        let started = std::time::Instant::now();
        let made = in_worker(&worker, &jpeg(10, 10), 600, 800).await;
        assert_eq!(made, Ok((b"made".to_vec(), "image/png".to_owned())));
        assert!(started.elapsed() < std::time::Duration::from_secs(5));
    }

    #[tokio::test]
    async fn the_worker_is_given_the_bounds_then_the_picture() {
        let picture = jpeg(10, 10);
        let worker = stand_in("printf 'image/png\n'; cat");
        let (echoed, _) = in_worker(&worker, &picture, 600, 800).await.unwrap();
        assert_eq!(&echoed[..4], &600u32.to_be_bytes());
        assert_eq!(&echoed[4..8], &800u32.to_be_bytes());
        assert_eq!(&echoed[8..], &picture[..]);
    }
}
