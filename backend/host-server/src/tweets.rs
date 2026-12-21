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

use std::{
    collections::HashMap,
    sync::{Mutex, Weak},
    time::Duration,
};

use tokio::sync::Semaphore;

use crate::{Reached, Server, Session, auth::Auth, media};

/// How many pictures and videos one browser's session may have on their way
/// at once: fewer than the server's own bound, so that one tab cannot take
/// them all.
const PER_SESSION: usize = 8;

/// How long a request waits for a place of its browser's.
const PLACE_WAIT: Duration = Duration::from_secs(30);

/// The places of a session, by its key: shared while any of them is held.
fn session_places(session: &str) -> Arc<Semaphore> {
    static PLACES: Mutex<Option<HashMap<String, Weak<Semaphore>>>> = Mutex::new(None);
    let key = Auth::session_key(session);
    let mut places = PLACES.lock().unwrap_or_else(|e| e.into_inner());
    let places = places.get_or_insert_with(HashMap::new);
    places.retain(|_, held| held.strong_count() > 0);
    if let Some(held) = places.get(&key).and_then(Weak::upgrade) {
        return held;
    }
    let made = Arc::new(Semaphore::new(PER_SESSION));
    places.insert(key, Arc::downgrade(&made));
    made
}

/// Whether a request comes from a page of this server itself, as the
/// browser tells: never from another site, another port of this machine
/// (the same site to a browser, which sends the cookie there) or the address
/// bar. With `by_the_user`, also what the user alone starts (`none`: Save
/// Image As, a picture opened in a tab of its own), which no page can. A
/// browser sends `Sec-Fetch-Site` with every request; one that does
/// not is held to `Origin` where it sends one.
pub(crate) fn from_own_page(server: &Server, request: &Request, by_the_user: bool) -> bool {
    let headers = request.headers();
    let site_ok = match headers.get("sec-fetch-site").map(|v| v.to_str()) {
        None => true,
        Some(Ok(site)) => site == "same-origin" || (by_the_user && site == "none"),
        Some(Err(_)) => false,
    };
    let origin_ok = !headers.contains_key(header::ORIGIN)
        || request
            .extensions()
            .get::<Reached>()
            .is_some_and(|reached| server.same_origin(reached, headers));
    site_ok && origin_ok
}

pub(crate) fn not_from_own_page() -> Response<Body> {
    media::failure(403, "this request does not come from this server's page")
}

pub(crate) fn failure(error: &dirac_core::protocol::BackendError) -> Response<Body> {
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
    if !from_own_page(&server, &request, false) {
        return not_from_own_page();
    }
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
    if !from_own_page(&server, &request, true) {
        return not_from_own_page();
    }
    let Some(url) = query_url(request.uri().query()) else {
        return media::failure(400, "no address");
    };
    // One range, said once: a repeated header is refused, not half read.
    let mut ranges = request.headers().get_all(header::RANGE).iter();
    let range = match (ranges.next(), ranges.next()) {
        (None, _) => None,
        (Some(range), None) => match range.to_str() {
            Ok(range) => Some(range),
            Err(_) => return media::failure(400, "not a range of bytes"),
        },
        (Some(_), Some(_)) => return media::failure(400, "more than one range"),
    };
    // A place of this browser's own, so that one tab cannot take every
    // place of the server.
    let Some(Session(session)) = request.extensions().get::<Session>().cloned() else {
        return media::failure(401, "sign in to the Dirac server first");
    };
    let place = match tokio::time::timeout(PLACE_WAIT, session_places(&session).acquire_owned())
        .await
    {
        Ok(Ok(place)) => place,
        _ => return media::failure(503, "too many pictures and videos at once in this browser"),
    };
    let fetched = match server.backend.tweet_media(&url, range).await {
        Ok(fetched) => fetched,
        Err(error) => return failure(&error),
    };
    if fetched.status == 416 {
        let mut response = media::base(416).header(header::CACHE_CONTROL, "no-store");
        if let Some(range) = &fetched.content_range {
            response = response.header(header::CONTENT_RANGE, range.as_str());
        }
        return response.body(Body::empty()).unwrap();
    }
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
    // A part at a time, as it comes: a video is never held whole, and a
    // browser that stops reading gives its places back.
    response
        .body(Body::from_stream(fetched.into_parts(Some(place))))
        .unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_session_cannot_take_every_place() {
        let one = session_places("session one");
        let held: Vec<_> = (0..PER_SESSION)
            .map(|_| one.clone().try_acquire_owned().unwrap())
            .collect();
        assert!(session_places("session one").try_acquire_owned().is_err());
        assert!(session_places("session two").try_acquire_owned().is_ok());
        drop(held);
        assert!(session_places("session one").try_acquire_owned().is_ok());
    }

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
