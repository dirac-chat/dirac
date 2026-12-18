//! Files handed to the backend for a command to name (`media.upload`,
//! `timeline.sendAttachment`, a key import): the raw body of one request, or
//! of several in a row, as the desktop app's `stage` takes them. The first
//! request answers with the file's ID; each later one names it in a
//! `Dirac-Stage-Id` header, and every request but the last carries
//! `Dirac-Stage-More: 1`. The parts go to a file on disk, readable by the
//! server alone, which the backend reads and deletes when a command takes
//! it. The first request of a file sent in parts may say its whole size in
//! `Dirac-Stage-Size`, so that one too large is refused before its parts
//! come. A file whose request a browser gives up is deleted at once, and so
//! is one the page gives up on, begun or whole, which it names to
//! `/_dirac/discard` ([`discard`]). One that no further part came for within
//! a day, or no command took, as of a tab closed in between, is deleted then
//! ([`Server::forget_left_files`]).

use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use axum::{
    Extension,
    body::{Body, Bytes},
    extract::{Request, State},
    http::{Response, StatusCode, header},
};
use futures_util::StreamExt;
use tokio::io::AsyncWriteExt;

use crate::{Server, Session, auth::Auth};

/// The most one request may carry.
const MAX_PART: usize = 9 * 1024 * 1024;
/// The most one file may hold.
const MAX_FILE: u64 = 8 * 1024 * 1024 * 1024;

/// How long a file waits for its next part, and a whole one for its command.
const LEFT_AFTER: Duration = Duration::from_secs(24 * 60 * 60);
/// How often files left longer than that are looked for.
const LOOK_EVERY: Duration = Duration::from_secs(60 * 60);

struct Partial {
    /// The session that started it, which alone may add to it.
    owner: String,
    file: Unfinished,
    size: u64,
    /// When its last part came.
    at: Instant,
}

/// A file still being sent, deleted when it is dropped before it is whole.
struct Unfinished(PathBuf);

impl Unfinished {
    fn whole(mut self) -> PathBuf {
        std::mem::take(&mut self.0)
    }
}

impl Drop for Unfinished {
    fn drop(&mut self) {
        if !self.0.as_os_str().is_empty() {
            let _ = std::fs::remove_file(&self.0);
        }
    }
}

pub struct Staging {
    dir: PathBuf,
    partial: Mutex<HashMap<String, Partial>>,
    /// The session that sent each whole file no command took yet, and when:
    /// it alone may drop it.
    whole: Mutex<HashMap<String, (String, Instant)>>,
}

impl Staging {
    /// Staging in `dir`, emptied first.
    pub fn new(dir: PathBuf) -> Result<Self, String> {
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir)
            .map_err(|e| format!("could not make {}: {e}", dir.display()))?;
        Ok(Self {
            dir,
            partial: Mutex::new(HashMap::new()),
            whole: Mutex::new(HashMap::new()),
        })
    }

    /// Forgets the files whose next part has not come for `age`, as those of
    /// a tab closed between two parts.
    fn forget_older_than(&self, age: Duration) {
        let mut partial = self.partial.lock().unwrap();
        partial.retain(|_, file| file.at.elapsed() < age);
        drop(partial);
        let mut whole = self.whole.lock().unwrap();
        whole.retain(|_, (_, at)| at.elapsed() < age);
    }

    /// Drops the file `id` that `owner` began or sent whole, if it did:
    /// whether a whole one is still the host's to delete.
    fn drop_file(&self, owner: &str, id: &str) -> bool {
        {
            let mut partial = self.partial.lock().unwrap();
            if partial.get(id).is_some_and(|p| p.owner == owner) {
                // Deleted from the disk as it is dropped.
                partial.remove(id);
                return false;
            }
        }
        let mut whole = self.whole.lock().unwrap();
        match whole.get(id) {
            Some((by, _)) if by == owner => whole.remove(id).is_some(),
            _ => false,
        }
    }
}

impl Server {
    /// Deletes the files that browsers left for `age`: begun and not
    /// finished, or whole and named by no command.
    fn forget_files_left_for(&self, age: Duration) {
        self.stage.forget_older_than(age);
        self.host.forget_copies(age);
    }

    /// Deletes the files that browsers left for a day, now and then, for as
    /// long as it is polled.
    pub(crate) async fn forget_left_files(&self) -> ! {
        loop {
            tokio::time::sleep(LOOK_EVERY).await;
            self.forget_files_left_for(LEFT_AFTER);
        }
    }
}

fn answer(status: StatusCode, body: String, json: bool) -> Response<Body> {
    Response::builder()
        .status(status)
        .header(
            header::CONTENT_TYPE,
            if json {
                "application/json"
            } else {
                "text/plain; charset=utf-8"
            },
        )
        .header(header::CACHE_CONTROL, "no-store")
        .body(Body::from(body))
        .unwrap()
}

fn refuse(status: StatusCode, why: &str) -> Response<Body> {
    answer(status, why.to_owned(), false)
}

pub(crate) async fn route(
    State(server): State<Arc<Server>>,
    Extension(Session(token)): Extension<Session>,
    request: Request,
) -> Response<Body> {
    let (id, more, whole_size) = {
        let header = |name: &str| {
            request
                .headers()
                .get(name)
                .and_then(|v| v.to_str().ok())
                .map(str::to_owned)
        };
        (
            header("dirac-stage-id"),
            header("dirac-stage-more").is_some_and(|v| v == "1"),
            header("dirac-stage-size").and_then(|v| v.parse::<u64>().ok()),
        )
    };
    if whole_size.is_some_and(|size| size > MAX_FILE) {
        return refuse(
            StatusCode::PAYLOAD_TOO_LARGE,
            "the file is larger than 8 GiB",
        );
    }
    let owner = Auth::session_key(&token);
    let staging = &server.stage;
    let (id, staged, mut size, append) = match id {
        None => {
            let id = format!("server-{}", crate::auth::random_token());
            let staged = Unfinished(staging.dir.join(&id));
            (id, staged, 0, false)
        }
        Some(id) => {
            let taken = {
                let mut partial = staging.partial.lock().unwrap();
                match partial.get(&id) {
                    Some(p) if p.owner == owner => partial.remove(&id),
                    _ => None,
                }
            };
            match taken {
                Some(p) => (id, p.file, p.size, true),
                None => return refuse(StatusCode::NOT_FOUND, "no such file is being sent"),
            }
        }
    };
    let file = {
        let mut options = tokio::fs::OpenOptions::new();
        options.write(true);
        if append {
            options.append(true);
        } else {
            options.create_new(true);
        }
        #[cfg(unix)]
        options.mode(0o600);
        options.open(&staged.0).await
    };
    let mut file = match file {
        Ok(file) => file,
        Err(error) => {
            tracing::warn!(%error, "could not stage a file");
            return refuse(StatusCode::INTERNAL_SERVER_ERROR, "could not keep the file");
        }
    };
    let mut part = 0usize;
    let mut body = request.into_body().into_data_stream();
    let failed = loop {
        match body.next().await {
            None => break None,
            Some(Err(_)) => break Some((StatusCode::BAD_REQUEST, "the file stopped coming")),
            Some(Ok(chunk)) => {
                part += chunk.len();
                size += chunk.len() as u64;
                if part > MAX_PART {
                    break Some((StatusCode::PAYLOAD_TOO_LARGE, "a part is larger than 9 MiB"));
                }
                if size > MAX_FILE {
                    break Some((
                        StatusCode::PAYLOAD_TOO_LARGE,
                        "the file is larger than 8 GiB",
                    ));
                }
                if file.write_all(&chunk).await.is_err() {
                    break Some((StatusCode::INTERNAL_SERVER_ERROR, "could not keep the file"));
                }
            }
        }
    };
    let flushed = file.flush().await;
    drop(file);
    if let Some((status, why)) = failed.or(flushed
        .err()
        .map(|_| (StatusCode::INTERNAL_SERVER_ERROR, "could not keep the file")))
    {
        return refuse(status, why);
    }
    if more {
        let partial = Partial {
            owner,
            file: staged,
            size,
            at: Instant::now(),
        };
        staging.partial.lock().unwrap().insert(id.clone(), partial);
    } else {
        tracing::debug!(%id, size, "staged a file");
        // The backend reads it when a command takes it, and deletes it then.
        server.host.put_copy(id.clone(), staged.whole());
        staging
            .whole
            .lock()
            .unwrap()
            .insert(id.clone(), (owner, Instant::now()));
    }
    answer(
        StatusCode::OK,
        serde_json::json!({ "id": id }).to_string(),
        true,
    )
}

#[derive(serde::Deserialize)]
pub(crate) struct Discard {
    id: String,
}

/// Drops a file this browser's page began or sent and gave up on, which no
/// command took: the user withdrew what it was for, or staging or the
/// command failed. A file a command took is gone already, and one of
/// another browser is not this one's to drop: naming either does nothing.
pub(crate) async fn discard(
    State(server): State<Arc<Server>>,
    Extension(Session(token)): Extension<Session>,
    body: Bytes,
) -> StatusCode {
    let Ok(Discard { id }) = serde_json::from_slice(&body) else {
        return StatusCode::BAD_REQUEST;
    };
    if server.stage.drop_file(&Auth::session_key(&token), &id) {
        tracing::debug!(%id, "dropped a staged file the page gave up on");
        server.host.discard_file(&id);
    }
    StatusCode::NO_CONTENT
}

#[cfg(test)]
mod tests {
    use dirac_core::{Backend, host::native::DirHost};

    use super::*;

    #[tokio::test]
    async fn files_left_by_a_browser_leave_the_disk() {
        let dir = std::env::temp_dir().join(format!("dirac-left-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let host = Arc::new(DirHost::new(dir.join("backend"), "Dirac test"));
        let backend = Backend::start(host.clone()).await.unwrap();
        let app =
            |path: &str| (path == "index.html").then(|| b"<!doctype html><head></head>".to_vec());
        let server = Server::for_tabs(backend, host, &dir.join("tabs"), 1, Arc::new(app)).unwrap();
        // Whole, and its tab closed before it sent the command.
        let whole = server.stage.dir.join("whole");
        std::fs::write(&whole, b"file").unwrap();
        server.host.put_copy("whole", &whole);
        server.forget_files_left_for(LEFT_AFTER);
        assert!(whole.exists());
        server.forget_files_left_for(Duration::ZERO);
        assert!(!whole.exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_file_nobody_finishes_leaves_the_disk() {
        let dir = std::env::temp_dir().join(format!("dirac-stage-{}", std::process::id()));
        let staging = Staging::new(dir.clone()).unwrap();
        let file = |name: &str| {
            let path = dir.join(name);
            std::fs::write(&path, b"part").unwrap();
            Unfinished(path)
        };
        // Its request was given up.
        drop(file("given-up"));
        assert!(!dir.join("given-up").exists());
        // Its next part never came.
        let waiting = Partial {
            owner: "session".to_owned(),
            file: file("waiting"),
            size: 4,
            at: Instant::now(),
        };
        staging
            .partial
            .lock()
            .unwrap()
            .insert("waiting".to_owned(), waiting);
        staging.forget_older_than(LEFT_AFTER);
        assert!(dir.join("waiting").exists());
        staging.forget_older_than(Duration::ZERO);
        assert!(!dir.join("waiting").exists());
        // A whole one stays for the command that takes it.
        assert!(file("whole").whole().exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_page_drops_only_its_own_files() {
        let dir = std::env::temp_dir().join(format!("dirac-drop-{}", std::process::id()));
        let staging = Staging::new(dir.clone()).unwrap();
        let begun = dir.join("begun");
        std::fs::write(&begun, b"part").unwrap();
        let partial = Partial {
            owner: "mine".to_owned(),
            file: Unfinished(begun.clone()),
            size: 4,
            at: Instant::now(),
        };
        staging
            .partial
            .lock()
            .unwrap()
            .insert("begun".to_owned(), partial);
        staging
            .whole
            .lock()
            .unwrap()
            .insert("whole".to_owned(), ("mine".to_owned(), Instant::now()));
        // Another browser's page names them: nothing happens.
        assert!(!staging.drop_file("theirs", "begun"));
        assert!(!staging.drop_file("theirs", "whole"));
        assert!(begun.exists());
        // Its own page: a begun file leaves the disk, a whole one the host.
        assert!(!staging.drop_file("mine", "begun"));
        assert!(!begun.exists());
        assert!(staging.drop_file("mine", "whole"));
        assert!(!staging.drop_file("mine", "whole"));
        assert!(!staging.drop_file("mine", "never staged"));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
