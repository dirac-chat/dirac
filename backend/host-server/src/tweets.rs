//! What a tab shows of a tweet ([`dirac_core::tweets`]), for a signed-in
//! tab only (the routes are behind [`crate::guard`]):
//!
//! - `/_dirac/tweets/api/<profile or tweet>`: FxTwitter's answer for it, as
//!   JSON;
//! - `/_dirac/tweets/media?url=<address>`: a picture or a video it names,
//!   by parts where the browser asks for a range.
//!
//! The tab's policy is unchanged: it still connects to this server only.

use std::sync::Arc;

use axum::{
    body::Body,
    extract::{Request, State},
    http::{Method, Response, header},
};

use crate::{Server, media};

fn failure(error: &dirac_core::protocol::BackendError) -> Response<Body> {
    use dirac_core::protocol::ErrorCode;
    let status = match error.code {
        ErrorCode::BadRequest | ErrorCode::Insecure => 400,
        _ => 502,
    };
    media::failure(status, &error.message)
}

fn query_url(query: Option<&str>) -> Option<String> {
    url::form_urlencoded::parse(query?.as_bytes())
        .find(|(key, _)| key == "url")
        .map(|(_, value)| value.into_owned())
}

/// FxTwitter's answer for the tweet or profile the path names.
pub async fn api(State(server): State<Arc<Server>>, request: Request) -> Response<Body> {
    let path = request
        .uri()
        .path()
        .strip_prefix("/_dirac/tweets/api")
        .unwrap_or_default();
    match server.backend.tweet_answer(path).await {
        Ok(body) => media::base(200)
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::CACHE_CONTROL, "private, max-age=300")
            .body(if request.method() == Method::HEAD {
                Body::empty()
            } else {
                Body::from(body)
            })
            .unwrap(),
        Err(error) => failure(&error),
    }
}

/// A picture or a video of a tweet, as it comes.
pub async fn media(State(server): State<Arc<Server>>, request: Request) -> Response<Body> {
    let Some(url) = query_url(request.uri().query()) else {
        return media::failure(400, "no address");
    };
    let range = request
        .headers()
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok());
    let fetched = match server.backend.tweet_media(&url, range).await {
        Ok(fetched) => fetched,
        Err(error) => return failure(&error),
    };
    let mut response = media::base(fetched.status)
        .header(header::CONTENT_TYPE, fetched.content_type)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CACHE_CONTROL, "private, max-age=86400");
    if let Some(length) = fetched.length {
        response = response.header(header::CONTENT_LENGTH, length);
    }
    if let Some(range) = &fetched.content_range {
        response = response.header(header::CONTENT_RANGE, range.as_str());
    }
    if request.method() == Method::HEAD {
        return response.body(Body::empty()).unwrap();
    }
    // A part at a time, as it comes: a video is never held whole.
    let parts = futures_util::stream::unfold(Some(fetched), |fetched| async move {
        let mut fetched = fetched?;
        match fetched.next_part().await {
            Ok(Some(part)) => Some((Ok(part), Some(fetched))),
            Ok(None) => None,
            Err(error) => {
                tracing::debug!(message = %error.message, "a tweet's media stopped");
                Some((Err(std::io::Error::other(error.message)), None))
            }
        }
    });
    response.body(Body::from_stream(parts)).unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_address_is_read_from_the_query() {
        assert_eq!(
            query_url(Some(
                "url=https%3A%2F%2Fpbs.twimg.com%2Fmedia%2Fa.jpg%3Fname%3Dsmall"
            ))
            .as_deref(),
            Some("https://pbs.twimg.com/media/a.jpg?name=small")
        );
        assert_eq!(query_url(Some("x=1")), None);
        assert_eq!(query_url(None), None);
    }
}
