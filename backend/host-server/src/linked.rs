//! `/_dirac/linked?url=<address>&download=<name>`: a picture a message
//! links to outside Matrix (one of a link preview or a gallery), saved for a
//! signed-in tab that cannot fetch it itself, because its website lets no
//! other site do so. The apps' window has it fetched the same way
//! (`host-tauri/src/save.rs`): without any token, over https from public
//! addresses only, at most 50 MiB, and only if it is a picture.
//!
//! A tab prepares it first, as it does a download of Matrix media
//! ([`crate::media`]), and learns the picture's type with it.

use std::sync::Arc;

use axum::{
    body::Body,
    extract::{Request, State},
    http::{Method, Response},
};
use dirac_core::{
    LinkedAsk,
    media_http::NOT_A_PICTURE,
    protocol::{BackendError, ErrorCode},
};

use crate::{
    Server,
    media::{self, Prepared},
    tweets::{failure, from_own_page, not_from_own_page},
};

/// The picture at `url`, once its first bytes show that it is one.
async fn start(server: &Server, url: &str) -> Result<Prepared, BackendError> {
    let file = server
        .backend
        .download_linked(url, LinkedAsk::ByTheApp)
        .await?;
    let prepared = Prepared::begin(file).await?;
    if prepared.picture().is_none() {
        return Err(BackendError::new(ErrorCode::BadRequest, NOT_A_PICTURE));
    }
    Ok(prepared)
}

pub async fn route(State(server): State<Arc<Server>>, request: Request) -> Response<Body> {
    if !from_own_page(&server, &request, false) {
        return not_from_own_page();
    }
    let query = request.uri().query();
    let value = |name: &str| {
        url::form_urlencoded::parse(query.unwrap_or_default().as_bytes())
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.into_owned())
    };
    let Some(url) = value("url") else {
        return media::failure(400, "no address");
    };
    let name = value("download").unwrap_or_default();
    let head = request.method() == Method::HEAD;
    // No account's: the key is the page's own, and the address is part of it.
    media::answer_download(
        &server.media,
        &format!("\n{url}"),
        query,
        &name,
        head,
        async || start(&server, &url).await,
        failure,
    )
    .await
}
