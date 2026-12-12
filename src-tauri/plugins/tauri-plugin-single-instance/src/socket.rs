// Copyright 2019-2023 Tauri Programme within The Commons Conservancy
// SPDX-License-Identifier: Apache-2.0
// SPDX-License-Identifier: MIT
// Changed for Dirac, see VENDOR.md.

//! The Unix socket a second start reaches the running copy through on macOS.

use std::{
    io::{ErrorKind, Read, Write},
    net::Shutdown,
    os::unix::net::UnixStream,
    path::Path,
};

use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::UnixListener,
};

use crate::{ANSWER_PATIENCE, Look};

const TAKEN: u8 = 1;
const ENDING: u8 = 2;

/// Hands a start to the copy that listens on `socket`, if one does. A copy
/// that is ending may refuse, or go without an answer.
pub(crate) fn hand_over(socket: &Path, cwd: &str, args: &[String]) -> Look {
    let mut stream = match UnixStream::connect(socket) {
        Ok(stream) => stream,
        // Nobody listens: none runs, or one ended without removing its file.
        Err(error)
            if matches!(
                error.kind(),
                ErrorKind::NotFound | ErrorKind::ConnectionRefused
            ) =>
        {
            return Look::Alone;
        }
        Err(error) => return Look::Again(error.to_string()),
    };
    let mut answer = [0];
    let asked = stream
        .set_read_timeout(Some(ANSWER_PATIENCE))
        .and_then(|()| stream.write_all(format!("{cwd}\0\0{}", args.join("\0")).as_bytes()))
        .and_then(|()| stream.shutdown(Shutdown::Write))
        .and_then(|()| stream.read_exact(&mut answer));
    match asked {
        Ok(()) if answer[0] == TAKEN => Look::Taken,
        Ok(()) => Look::Again("it is ending".to_owned()),
        Err(error) => Look::Again(error.to_string()),
    }
}

/// Answers second starts for as long as the app runs, each on its own, so
/// that one that says nothing holds up none after it.
pub(crate) async fn answer(
    listener: UnixListener,
    take: impl Fn(Vec<String>, String) -> bool + Clone + Send + 'static,
) {
    loop {
        let mut stream = match listener.accept().await {
            Ok((stream, _)) => stream,
            Err(error) => {
                tracing::debug!("single_instance failed to be notified: {error}");
                tokio::time::sleep(crate::STEP).await;
                continue;
            }
        };
        let take = take.clone();
        tokio::spawn(async move {
            let mut start = Vec::new();
            if let Err(error) = stream.read_to_end(&mut start).await {
                tracing::debug!("single_instance failed to be notified: {error}");
                return;
            }
            let start = String::from_utf8_lossy(&start).into_owned();
            let (cwd, args) = start.split_once("\0\0").unwrap_or_default();
            let args = args.split('\0').map(String::from).collect();
            let cwd = cwd.to_owned();
            // It may wait for the main thread.
            let taken = tokio::task::spawn_blocking(move || take(args, cwd)).await;
            let answer = if taken.unwrap_or(false) {
                TAKEN
            } else {
                ENDING
            };
            let _ = stream.write_all(&[answer]).await;
        });
    }
}

#[cfg(test)]
mod tests {
    use std::{
        path::PathBuf,
        sync::{
            Arc, Mutex,
            atomic::{AtomicBool, Ordering},
        },
    };

    use super::*;

    /// A socket of the test's own, in a short path.
    fn path(name: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!("si-{}-{name}", std::process::id()));
        let _ = std::fs::remove_file(&path);
        path
    }

    async fn start(socket: &Path, args: &[&str]) -> Look {
        let socket = socket.to_owned();
        let args: Vec<String> = args.iter().map(ToString::to_string).collect();
        tokio::task::spawn_blocking(move || hand_over(&socket, "/home/me", &args))
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn the_running_copy_takes_a_start_and_refuses_one_while_it_ends() {
        let socket = path("answers");
        let ending = Arc::new(AtomicBool::new(false));
        let starts = Arc::new(Mutex::new(Vec::new()));
        let listener = UnixListener::bind(&socket).unwrap();
        tokio::spawn(answer(listener, {
            let (ending, starts) = (ending.clone(), starts.clone());
            move |args, cwd| {
                starts.lock().unwrap().push((args, cwd));
                !ending.load(Ordering::SeqCst)
            }
        }));
        // One that connects and says nothing does not stand in the way.
        let _silent = UnixStream::connect(&socket).unwrap();
        assert!(matches!(start(&socket, &["app", ""]).await, Look::Taken));
        ending.store(true, Ordering::SeqCst);
        assert!(matches!(start(&socket, &["app"]).await, Look::Again(_)));
        assert_eq!(
            *starts.lock().unwrap(),
            [
                (vec!["app".to_owned(), String::new()], "/home/me".to_owned()),
                (vec!["app".to_owned()], "/home/me".to_owned()),
            ]
        );
        let _ = std::fs::remove_file(&socket);
    }

    #[tokio::test]
    async fn a_copy_gone_without_an_answer_is_looked_for_again_and_then_not_found() {
        let socket = path("gone");
        assert!(matches!(start(&socket, &["app"]).await, Look::Alone));
        let listener = std::os::unix::net::UnixListener::bind(&socket).unwrap();
        // It takes the connection and ends.
        let ended = std::thread::spawn(move || drop(listener.accept().unwrap()));
        assert!(matches!(start(&socket, &["app"]).await, Look::Again(_)));
        ended.join().unwrap();
        // Its file stayed behind.
        assert!(matches!(start(&socket, &["app"]).await, Look::Alone));
        let _ = std::fs::remove_file(&socket);
    }
}
