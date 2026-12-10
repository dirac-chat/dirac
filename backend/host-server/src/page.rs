//! The server's own sign-in page: one field for the secret, in the app's
//! look, light or dark as the system is.

use std::sync::Arc;

use axum::{
    Form,
    body::Body,
    extract::{FromRequest, Request, State},
    http::{HeaderMap, Response, StatusCode, header},
};
use serde::Deserialize;

use crate::{Reached, Server, Session, auth};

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
    // The mark as the tab's icon too: a browser that finds none asks for
    // `/favicon.ico`, which a browser not signed in may not have.
    let icon = percent_encoding::utf8_percent_encode(mark, percent_encoding::NON_ALPHANUMERIC);
    let html = format!(
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\" /><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\" /><link rel=\"icon\" href=\"data:image/svg+xml,{icon}\" /><title>Sign in to the Dirac server</title><style>{STYLE}</style></head><body><main><header>{mark}<h1>Dirac server</h1></header><p>Enter the server's sign-in secret. It is in the secret file on the server.</p><form method=\"post\" action=\"/_dirac/signin\"><label for=\"secret\">Sign-in secret</label><input id=\"secret\" name=\"secret\" type=\"password\" autocomplete=\"current-password\" autofocus required /><button type=\"submit\">Sign in</button></form>{error}</main></body></html>"
    );
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::CONTENT_SECURITY_POLICY, PAGE_CSP)
        .header(header::X_FRAME_OPTIONS, "DENY")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .body(Body::from(html))
        .unwrap()
}

/// The app's mark, from the web client, put into the page itself: nothing
/// of the web client is served before signing in.
pub(crate) fn mark(server: &Server) -> String {
    std::fs::read_to_string(server.config.web_dir.join("res/svg/dirac.svg"))
        .ok()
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
    page(StatusCode::OK, &mark(&server), None)
}

#[derive(Deserialize)]
pub(crate) struct SignIn {
    secret: String,
}

pub(crate) async fn sign_in(State(server): State<Arc<Server>>, request: Request) -> Response<Body> {
    let reached = *request
        .extensions()
        .get::<Reached>()
        .expect("the transport layer runs first");
    let headers = request.headers().clone();
    if !server.same_origin(&reached, &headers) {
        return crate::web::status(
            StatusCode::FORBIDDEN,
            "this request does not come from this server's page",
        );
    }
    let Ok(Form(form)) = <Form<SignIn> as FromRequest<()>>::from_request(request, &()).await else {
        return page(
            StatusCode::BAD_REQUEST,
            &mark(&server),
            Some("Enter the secret."),
        );
    };
    match server.auth.sign_in(reached.client, &form.secret) {
        Ok(token) => see_other("/")
            .header(
                header::SET_COOKIE,
                auth::set_cookie(Some(&token), reached.https),
            )
            .body(Body::empty())
            .unwrap(),
        Err(auth::Refusal::Wrong) => page(
            StatusCode::UNAUTHORIZED,
            &mark(&server),
            Some("That is not the secret."),
        ),
        Err(auth::Refusal::Locked(wait)) => {
            let minutes = wait.as_secs().div_ceil(60).max(1);
            let message = format!(
                "Too many wrong tries. Try again in {minutes} minute{}.",
                if minutes == 1 { "" } else { "s" }
            );
            page(
                StatusCode::TOO_MANY_REQUESTS,
                &mark(&server),
                Some(&message),
            )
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
    if let Some(Session(token)) = request.extensions().get::<Session>() {
        server.auth.sign_out(token);
        // Nobody may be listening.
        let told = server
            .signed_out
            .send(auth::Auth::session_key(token))
            .unwrap_or(0);
        tracing::info!(sockets = told, "a browser signed out");
    }
    see_other("/_dirac/signin")
        .header(header::SET_COOKIE, auth::set_cookie(None, https))
        .body(Body::empty())
        .unwrap()
}
