//! Files handed to the backend for a command to name (`media.upload`,
//! `timeline.sendAttachment`, a key import): the raw body of one request, or
//! of several in a row, as the desktop app's `stage` takes them. The first
//! request answers with the file's ID; each later one names it in a
//! `Dirac-Stage-Id` header, and every request but the last carries
//! `Dirac-Stage-More: 1`. The parts go to a file on disk, readable by the
//! server alone, which the backend reads and deletes when a command takes
//! it. What a browser never finished is gone at the next start.

use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Mutex},
};

use axum::{
    Extension,
    body::Body,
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

struct Partial {
    /// The session that started it, which alone may add to it.
    owner: String,
    path: PathBuf,
    size: u64,
}

pub struct Staging {
    dir: PathBuf,
    partial: Mutex<HashMap<String, Partial>>,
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
        })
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
    let (id, more) = {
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
        )
    };
    let owner = Auth::session_key(&token);
    let staging = &server.stage;
    let (id, path, mut size, append) = match id {
        None => {
            let id = format!("server-{}", crate::auth::random_token());
            let path = staging.dir.join(&id);
            (id, path, 0, false)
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
                Some(p) => (id, p.path, p.size, true),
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
        options.open(&path).await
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
        let _ = tokio::fs::remove_file(&path).await;
        return refuse(status, why);
    }
    if more {
        staging
            .partial
            .lock()
            .unwrap()
            .insert(id.clone(), Partial { owner, path, size });
    } else {
        tracing::debug!(%id, size, "staged a file");
        // The backend reads it when a command takes it, and deletes it then.
        server.host.put_copy(id.clone(), path);
    }
    answer(
        StatusCode::OK,
        serde_json::json!({ "id": id }).to_string(),
        true,
    )
}
