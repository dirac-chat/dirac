//! The server's own sign-in page: one field for the secret, in the app's
//! look, light or dark as the system is. For the desktop app's browser
//! tabs, the address the app opens instead, and what a browser it has not
//! let in sees.

use std::{
    collections::VecDeque,
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    Extension, Form,
    body::Body,
    extract::{ConnectInfo, FromRequest, Query, Request, State},
    http::{HeaderMap, Response, StatusCode, header},
};
use serde::Deserialize;
use tokio::sync::oneshot;

use crate::{Reached, Server, Session, auth, https, neighbor};

const STYLE: &str = "
:root { color-scheme: light dark; --bg: #f2f2f2; --card: #ffffff; --line: #d9d9d9; --text: #1a1a1a; --muted: #5c5c5c; --field: #f5f5f5; --accent: #1a1a1a; --on-accent: #ffffff; --bad: #b3261e; }
@media (prefers-color-scheme: dark) { :root { --bg: #141414; --card: #1f1f1f; --line: #313131; --text: #f0f0f0; --muted: #a3a3a3; --field: #262626; --accent: #f0f0f0; --on-accent: #141414; --bad: #f2b8b5; } }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 16px; background: var(--bg); color: var(--text); font: 15px/1.45 system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif; }
main { width: 100%; max-width: 380px; background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 24px; }
header { display: flex; align-items: center; gap: 12px; margin-bottom: 16px; }
header svg { width: 28px; height: 28px; }
header svg path { fill: currentColor; }
h1 { font-size: 20px; margin: 0; font-weight: 650; }
p { margin: 0 0 16px; color: var(--muted); }
label { display: block; font-size: 13px; font-weight: 600; margin-bottom: 6px; }
input { width: 100%; padding: 10px 12px; font: inherit; color: var(--text); background: var(--field); border: 1px solid var(--line); border-radius: 8px; }
input:focus { outline: 2px solid var(--accent); outline-offset: 1px; }
button { margin-top: 16px; width: 100%; padding: 10px 12px; font: inherit; font-weight: 600; color: var(--on-accent); background: var(--accent); border: 0; border-radius: 8px; cursor: pointer; }
.error { color: var(--bad); margin: 12px 0 0; }
";

/// The page's own rules: nothing runs, nothing loads but its icon, which is
/// in the page, and it is never framed.
const PAGE_CSP: &str = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

fn escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn page(status: StatusCode, mark: &str, error: Option<&str>) -> Response<Body> {
    let error = error
        .map(|e| format!("<p class=\"error\" role=\"alert\">{}</p>", escape(e)))
        .unwrap_or_default();
    let body = format!(
        "<p>Enter the server's sign-in secret. It is in the secret file on the server.</p><form method=\"post\" action=\"/_dirac/signin\"><label for=\"secret\">Sign-in secret</label><input id=\"secret\" name=\"secret\" type=\"password\" autocomplete=\"current-password\" autofocus required /><button type=\"submit\">Sign in</button></form>{error}"
    );
    document(
        status,
        mark,
        "Sign in to the Dirac server",
        "Dirac server",
        &body,
    )
}

/// What a browser the desktop app has not let in sees.
fn tabs_page(status: StatusCode, mark: &str, error: Option<&str>) -> Response<Body> {
    let error = error
        .map(|e| format!("<p class=\"error\" role=\"alert\">{}</p>", escape(e)))
        .unwrap_or_default();
    let body = format!(
        "<p>This browser is not connected to Dirac. To use Dirac here, choose Open in Browser in Dirac: in the menu of its tray icon, or in Settings, Desktop.</p>{error}"
    );
    document(status, mark, "Dirac", "Dirac", &body)
}

fn document(
    status: StatusCode,
    mark: &str,
    title: &str,
    heading: &str,
    body: &str,
) -> Response<Body> {
    document_under(PAGE_CSP, status, mark, title, heading, body)
}

/// A page under the rules of `csp`.
fn document_under(
    csp: &str,
    status: StatusCode,
    mark: &str,
    title: &str,
    heading: &str,
    body: &str,
) -> Response<Body> {
    // The mark as the tab's icon too: a browser that finds none asks for
    // `/favicon.ico`, which a browser not signed in may not have.
    let icon = percent_encoding::utf8_percent_encode(mark, percent_encoding::NON_ALPHANUMERIC);
    let html = format!(
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\" /><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\" /><link rel=\"icon\" href=\"data:image/svg+xml,{icon}\" /><title>{title}</title><style>{STYLE}</style></head><body><main><header>{mark}<h1>{heading}</h1></header>{body}</main></body></html>"
    );
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::CONTENT_SECURITY_POLICY, csp)
        .header(header::X_FRAME_OPTIONS, "DENY")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .body(Body::from(html))
        .unwrap()
}

/// The app's mark, from the web client, put into the page itself: nothing
/// of the web client is served before signing in.
pub(crate) fn mark(web: &crate::web::Web) -> String {
    web.file("res/svg/dirac.svg")
        .and_then(|bytes| String::from_utf8(bytes).ok())
        .filter(|svg| svg.trim_start().starts_with("<svg") && !svg.contains("<script"))
        .map(|svg| svg.replacen("<svg", "<svg aria-hidden=\"true\"", 1))
        .unwrap_or_default()
}

fn see_other(to: &str) -> axum::http::response::Builder {
    Response::builder()
        .status(StatusCode::SEE_OTHER)
        .header(header::LOCATION, to)
        .header(header::CACHE_CONTROL, "no-store")
}

pub(crate) async fn sign_in_page(
    State(server): State<Arc<Server>>,
    headers: HeaderMap,
) -> Response<Body> {
    if server.session(&headers).is_some() {
        return see_other("/").body(Body::empty()).unwrap();
    }
    if server.tabs().is_some() {
        return tabs_page(StatusCode::OK, &server.mark, None);
    }
    page(StatusCode::OK, &server.mark, None)
}

#[derive(Deserialize)]
pub(crate) struct SignIn {
    secret: String,
}

/// The most a sign-in form may hold.
const MAX_FORM: usize = 64 * 1024;
/// How long one may take to come.
const FORM_WITHIN: Duration = Duration::from_secs(10);
/// How many may be on their way at once: one more takes the place of the one
/// that has been coming for longest. A form comes in one piece, or nearly.
const FORMS: usize = 32;

/// The sign-in forms on their way, the oldest first: each hears here that
/// it lost its place.
#[derive(Default)]
pub(crate) struct Forms(Mutex<VecDeque<oneshot::Sender<()>>>);

impl Forms {
    /// The whole of a form, if it comes `within` that time, is no larger
    /// than one may be and keeps its place.
    async fn read(&self, body: Body, within: Duration) -> Option<axum::body::Bytes> {
        let (place, lost) = oneshot::channel();
        {
            let mut coming = self.0.lock().unwrap();
            coming.retain(|other| !other.is_closed());
            if coming.len() == FORMS {
                coming.pop_front();
            }
            coming.push_back(place);
        }
        tokio::select! {
            form = axum::body::to_bytes(body, MAX_FORM) => form.ok(),
            () = tokio::time::sleep(within) => None,
            _ = lost => None,
        }
    }
}

pub(crate) async fn sign_in(State(server): State<Arc<Server>>, request: Request) -> Response<Body> {
    let reached = *request
        .extensions()
        .get::<Reached>()
        .expect("the transport layer runs first");
    let headers = request.headers().clone();
    // The desktop app's tabs have no secret to give.
    if server.tabs().is_some() {
        return crate::web::status(StatusCode::NOT_FOUND, "not found");
    }
    if !server.same_origin(&reached, &headers) {
        return crate::web::status(
            StatusCode::FORBIDDEN,
            "this request does not come from this server's page",
        );
    }
    let (head, body) = request.into_parts();
    let Some(body) = server.forms.read(body, FORM_WITHIN).await else {
        return page(
            StatusCode::REQUEST_TIMEOUT,
            &server.mark,
            Some("The secret did not arrive. Try again."),
        );
    };
    let request = Request::from_parts(head, Body::from(body));
    let Ok(Form(form)) = <Form<SignIn> as FromRequest<()>>::from_request(request, &()).await else {
        return page(
            StatusCode::BAD_REQUEST,
            &server.mark,
            Some("Enter the secret."),
        );
    };
    match server.auth.sign_in(reached.client, &form.secret) {
        Ok(token) => see_other("/")
            .header(
                header::SET_COOKIE,
                server.set_cookie(Some(&token), reached.https),
            )
            .body(Body::empty())
            .unwrap(),
        Err(auth::Refusal::Wrong) => page(
            StatusCode::UNAUTHORIZED,
            &server.mark,
            Some("That is not the secret."),
        ),
        Err(auth::Refusal::Locked(wait)) => {
            let minutes = wait.as_secs().div_ceil(60).max(1);
            let message = format!(
                "Too many wrong tries. Try again in {minutes} minute{}.",
                if minutes == 1 { "" } else { "s" }
            );
            page(StatusCode::TOO_MANY_REQUESTS, &server.mark, Some(&message))
        }
    }
}

pub(crate) async fn sign_out(
    State(server): State<Arc<Server>>,
    request: Request,
) -> Response<Body> {
    let https = request
        .extensions()
        .get::<Reached>()
        .is_some_and(|r| r.https);
    let mut kept = Ok(());
    if let Some(Session(token)) = request.extensions().get::<Session>() {
        kept = server.auth.sign_out(token);
        #[cfg(feature = "turn")]
        if let Some(turn) = &server.turn {
            turn.sign_out(token).await;
        }
        // Nobody may be listening.
        let told = server
            .signed_out
            .send(auth::Auth::session_key(token))
            .unwrap_or(0);
        tracing::info!(sockets = told, "a browser signed out");
    }
    if let Err(error) = kept {
        let message = format!(
            "This browser is signed out. The server could not write that down yet ({error}), and tries again until it can: look after its disk before you restart it."
        );
        let status = StatusCode::INTERNAL_SERVER_ERROR;
        let mut said = if server.tabs().is_some() {
            tabs_page(status, &server.mark, Some(&message))
        } else {
            page(status, &server.mark, Some(&message))
        };
        if let Ok(cookie) = server.set_cookie(None, https).parse() {
            said.headers_mut().insert(header::SET_COOKIE, cookie);
        }
        return said;
    }
    see_other("/_dirac/signin")
        .header(header::SET_COOKIE, server.set_cookie(None, https))
        .body(Body::empty())
        .unwrap()
}

#[derive(Deserialize)]
pub(crate) struct Opening {
    #[serde(default)]
    token: String,
}

/// The address the desktop app opens in the browser: its one-time token
/// lets this browser in for good (until it signs out, or the tabs are
/// turned off), and the page it leads to has the token no more. Only a
/// browser of the app's own user may use it ([`neighbor`]).
pub(crate) async fn open(
    State(server): State<Arc<Server>>,
    Query(opening): Query<Opening>,
    request: Request,
) -> Response<Body> {
    let Some(tabs) = server.tabs() else {
        return crate::web::status(StatusCode::NOT_FOUND, "not found");
    };
    let https = request
        .extensions()
        .get::<Reached>()
        .is_some_and(|r| r.https);
    let own = request
        .extensions()
        .get::<ConnectInfo<https::Peer>>()
        .is_some_and(|ConnectInfo(peer)| neighbor::is_own_user(peer.address, tabs.port()));
    if !own {
        tracing::warn!("an opening address was refused: another user of this computer opened it");
        return tabs_page(
            StatusCode::FORBIDDEN,
            &server.mark,
            Some("Dirac runs as another user of this computer."),
        );
    }
    if !tabs.redeem(&opening.token) {
        tracing::warn!("an opening address was refused: its token was missing, used or old");
        return tabs_page(
            StatusCode::FORBIDDEN,
            &server.mark,
            Some(
                "This address was used already, or has expired. Choose Open in Browser in Dirac again.",
            ),
        );
    }
    let token = server.auth.new_session();
    tracing::info!("a browser was let in to Dirac's tabs");
    let to = if !https && tabs.offered().is_some() {
        OPENING_PATH
    } else {
        "/"
    };
    see_other(to)
        .header(header::SET_COOKIE, server.set_cookie(Some(&token), https))
        .body(Body::empty())
        .unwrap()
}

/// Where a tab opens while the app has HTTPS to offer.
pub(crate) const OPENING_PATH: &str = "/_dirac/opening";
/// The page there shows nothing unless it takes a while.
const OPENING_STYLE: &str = "@keyframes late { from { visibility: hidden; } to { visibility: visible; } } main { animation: late 1ms 400ms both; }";

/// The page there: it has the tab go on to the app over HTTPS if the browser
/// takes the certificate, and else over HTTP (`tabs.js`), before anything of
/// the app loads.
pub(crate) async fn opening(State(server): State<Arc<Server>>, request: Request) -> Response<Body> {
    let https = request
        .extensions()
        .get::<Reached>()
        .is_some_and(|r| r.https);
    let offered = server
        .tabs()
        .filter(|_| !https)
        .and_then(|tabs| Some((tabs.secure_origin()?, tabs.may_go_unnoticed())));
    let Some((to, new)) = offered else {
        return see_other("/").body(Body::empty()).unwrap();
    };
    let opening = if new { "new" } else { "known" };
    document_under(
        &format!("{PAGE_CSP}; script-src 'self'; connect-src 'self' {to}"),
        StatusCode::OK,
        &server.mark,
        "Dirac",
        "Dirac",
        &format!(
            "<style>{OPENING_STYLE}</style><p>Opening…</p><script src=\"{TABS_SCRIPT_PATH}\" data-to=\"{to}\" data-opening=\"{opening}\"></script>"
        ),
    )
}

/// What the app's page in a tab over HTTP begins with while the app has
/// HTTPS to offer at `to`: the script that moves the tab there.
pub(crate) const TABS_SCRIPT_PATH: &str = "/_dirac/tabs.js";

pub(crate) fn tabs_head(to: &str) -> String {
    format!("<script src=\"{TABS_SCRIPT_PATH}\" data-to=\"{to}\"></script>")
}

pub(crate) async fn tabs_script(State(server): State<Arc<Server>>) -> Response<Body> {
    if let Some(tabs) = server.tabs() {
        tabs.ready_to_ask().await;
    }
    Response::builder()
        .header(header::CONTENT_TYPE, "text/javascript; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .body(Body::from(include_str!("tabs.js")))
        .unwrap()
}

/// What a tab over HTTP asks HTTPS for, to learn whether this browser takes
/// the app's certificate: the answer itself says nothing.
pub(crate) async fn secure() -> Response<Body> {
    Response::builder()
        .status(StatusCode::NO_CONTENT)
        .header(header::CACHE_CONTROL, "no-store")
        .header("cross-origin-resource-policy", "cross-origin")
        .body(Body::empty())
        .unwrap()
}

/// The most a browser may hand over of what it keeps for a page: browsers
/// keep some 5 million characters.
const MAX_KEPT: usize = 32 * 1024 * 1024;

/// Takes what the browser kept for a tab over HTTP and answers with the
/// address, good once, at which the tab goes on over HTTPS.
pub(crate) async fn depart(
    State(server): State<Arc<Server>>,
    Extension(Session(session)): Extension<Session>,
    request: Request,
) -> Response<Body> {
    let not_found = || crate::web::status(StatusCode::NOT_FOUND, "not found");
    let Some(tabs) = server.tabs() else {
        return not_found();
    };
    let Ok(kept) = axum::body::to_bytes(request.into_body(), MAX_KEPT).await else {
        return crate::web::status(StatusCode::PAYLOAD_TOO_LARGE, "too much is kept");
    };
    let Ok(kept) = serde_json::from_slice::<std::collections::BTreeMap<String, String>>(&kept)
    else {
        return crate::web::status(StatusCode::BAD_REQUEST, "not what a browser keeps");
    };
    let kept = serde_json::to_string(&kept).expect("strings are JSON");
    match tabs.depart(session, kept) {
        Some(address) => Response::builder()
            .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
            .header(header::CACHE_CONTROL, "no-store")
            .body(Body::from(address))
            .unwrap(),
        None => not_found(),
    }
}

/// Where a tab arrives over HTTPS: its browser gets the cookie of the
/// session it had, and the page puts what it kept in its place and goes on
/// to the app.
pub(crate) async fn arrive(
    State(server): State<Arc<Server>>,
    Query(opening): Query<Opening>,
    request: Request,
) -> Response<Body> {
    let https = request
        .extensions()
        .get::<Reached>()
        .is_some_and(|r| r.https);
    let Some(tabs) = server.tabs().filter(|_| https) else {
        return crate::web::status(StatusCode::NOT_FOUND, "not found");
    };
    let Some(arrival) = tabs.arrive(&opening.token) else {
        // Used already (a reload, the browser's Back): the app's page, or
        // how to open it.
        return see_other("/").body(Body::empty()).unwrap();
    };
    let nonce = auth::random_token();
    let kept = arrival.kept.replace('<', "\\u003c");
    let html = format!(
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\" /><meta name=\"color-scheme\" content=\"light dark\" /><title>Dirac</title></head><body><script type=\"application/json\" id=\"kept\">{kept}</script><script nonce=\"{nonce}\">{}</script></body></html>",
        include_str!("arrive.js")
    );
    Response::builder()
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .header(
            header::CONTENT_SECURITY_POLICY,
            format!(
                "default-src 'none'; script-src 'nonce-{nonce}'; frame-ancestors 'none'; base-uri 'none'"
            ),
        )
        .header(header::X_FRAME_OPTIONS, "DENY")
        .header(
            header::SET_COOKIE,
            server.set_cookie(Some(&arrival.session), true),
        )
        .body(Body::from(html))
        .unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Bytes;

    /// A form whose end does not come.
    fn unfinished() -> Body {
        Body::from_stream(futures_util::stream::pending::<std::io::Result<Bytes>>())
    }

    #[tokio::test]
    async fn a_form_comes_whole_in_time_and_in_size_or_not_at_all() {
        let forms = Forms::default();
        let long = Duration::from_secs(60);
        let whole = forms.read(Body::from("secret=a"), long).await;
        assert_eq!(whole.as_deref(), Some(&b"secret=a"[..]));
        let large = Body::from(vec![b'a'; MAX_FORM + 1]);
        assert!(forms.read(large, long).await.is_none());
        let short = Duration::from_millis(20);
        assert!(forms.read(unfinished(), short).await.is_none());
    }

    #[tokio::test]
    async fn the_form_that_has_been_coming_for_longest_gives_way() {
        let forms = Arc::new(Forms::default());
        let start = || {
            let forms = forms.clone();
            tokio::spawn(async move { forms.read(unfinished(), Duration::from_secs(60)).await })
        };
        let first = start();
        tokio::task::yield_now().await;
        let others: Vec<_> = (1..FORMS).map(|_| start()).collect();
        tokio::task::yield_now().await;
        // One that comes whole takes a place too, and gives it back.
        assert!(!first.is_finished());
        let whole = forms
            .read(Body::from("secret=a"), Duration::from_secs(60))
            .await;
        assert!(whole.is_some());
        let gone = tokio::time::timeout(Duration::from_secs(10), first).await;
        assert!(gone.expect("the oldest gives way").unwrap().is_none());
        assert!(others.iter().all(|other| !other.is_finished()));
    }
}
