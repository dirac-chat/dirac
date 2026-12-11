//! The built web client, served as the deployed web client is: the headers
//! its `_headers` file gives every path (the same Content Security Policy),
//! assets kept forever, and every other address answered with the app's
//! page, whose router reads it.

use std::path::{Component, Path, PathBuf};

use axum::{
    body::Body,
    http::{HeaderMap, HeaderName, HeaderValue, Response, StatusCode, header},
};

use crate::config::Calls;

/// What tells the page it is served by this server.
pub const HOST_META: &str = r#"<meta name="dirac-host" content="server" />"#;

/// One rule of a `_headers` file.
struct Rule {
    pattern: String,
    remove: Vec<HeaderName>,
    set: Vec<(HeaderName, HeaderValue)>,
}

impl Rule {
    fn matches(&self, path: &str) -> bool {
        match self.pattern.strip_suffix('*') {
            Some(prefix) => path.starts_with(prefix),
            None => path == self.pattern,
        }
    }
}

/// Reads a `_headers` file: a path pattern on a line of its own, then its
/// headers indented below it, `Name: value`, or `! Name` to drop what an
/// earlier rule set.
fn parse_headers(text: &str) -> Vec<Rule> {
    let mut rules: Vec<Rule> = Vec::new();
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if !line.starts_with(char::is_whitespace) {
            rules.push(Rule {
                pattern: trimmed.to_owned(),
                remove: Vec::new(),
                set: Vec::new(),
            });
            continue;
        }
        let Some(rule) = rules.last_mut() else {
            continue;
        };
        if let Some(name) = trimmed.strip_prefix('!') {
            if let Ok(name) = HeaderName::try_from(name.trim()) {
                rule.remove.push(name);
            }
        } else if let Some((name, value)) = trimmed.split_once(':')
            && let (Ok(name), Ok(value)) = (
                HeaderName::try_from(name.trim()),
                HeaderValue::try_from(value.trim()),
            )
        {
            rule.set.push((name, value));
        }
    }
    rules
}

/// What Element Call's frame may reach, beside this server.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CallFrame {
    /// Calls are off: nothing, and no WebRTC.
    Off,
    /// The frame's requests and signaling go through this server, its
    /// media by WebRTC to the call's server (directly, or through the
    /// server's TURN relay, which the frame's script holds it to).
    Relayed,
    /// Calls are direct while a proxy carries the server's requests, which
    /// the frame's WebSocket cannot go through: the frame reaches the call
    /// service and the SFU itself.
    Open,
}

impl CallFrame {
    pub fn of(calls: Calls, proxy: bool) -> Self {
        match calls {
            Calls::Off => CallFrame::Off,
            Calls::Direct if proxy => CallFrame::Open,
            Calls::Direct | Calls::Relay => CallFrame::Relayed,
        }
    }
}

/// The Content Security Policy the server sends beside the web client's
/// own, with every answer: a page, frame or worker of this server loads
/// from and connects to this server only, so that the browser contacts
/// nothing else, even where a part of the client would try. Only
/// Element Call's frame may use WebRTC, unless calls are off, and only
/// [`CallFrame::Open`] lets it connect elsewhere. `origin` is the
/// server's, for its WebSocket.
pub fn own_origin_policy(origin: Option<&str>, path: &str, frame: CallFrame) -> String {
    let socket = origin.and_then(|origin| {
        origin
            .strip_prefix("https://")
            .map(|host| format!(" wss://{host}"))
            .or_else(|| {
                origin
                    .strip_prefix("http://")
                    .map(|host| format!(" ws://{host}"))
            })
    });
    let call_frame = path.starts_with("/public/element-call/");
    let mut policy = String::new();
    if !(call_frame && frame == CallFrame::Open) {
        policy.push_str(&format!(
            "connect-src 'self' blob: data:{}; ",
            socket.unwrap_or_default()
        ));
    }
    if !(call_frame && frame != CallFrame::Off) {
        policy.push_str("webrtc 'block'; ");
    }
    policy.push_str(
        "img-src 'self' data: blob:; media-src 'self' data: blob:; font-src 'self' data:; \
         style-src 'self' 'unsafe-inline'; frame-src 'self'; child-src 'self' blob:; \
         worker-src 'self' blob:; manifest-src 'self'; object-src 'none'; form-action 'self'; \
         base-uri 'self'",
    );
    policy
}

pub struct Web {
    root: PathBuf,
    rules: Vec<Rule>,
    /// The app's page, with [`HOST_META`] in it.
    index: Vec<u8>,
    /// Element Call's page, where it is.
    call_page: Option<PathBuf>,
}

impl Web {
    /// The web client at `root`, its page saying who serves it and what
    /// calls may do (`calls`).
    pub fn load(root: &Path, calls: Calls) -> Result<Self, String> {
        let root = root
            .canonicalize()
            .map_err(|e| format!("the web client is not at {}: {e}", root.display()))?;
        let page = std::fs::read_to_string(root.join("index.html")).map_err(|e| {
            format!(
                "the web client at {} has no index.html: {e}",
                root.display()
            )
        })?;
        let index = match page.find("</head>") {
            Some(at) => format!(
                "{}{HOST_META}\n<meta name=\"dirac-calls\" content=\"{}\" />\n{}",
                &page[..at],
                calls.name(),
                &page[at..]
            ),
            None => return Err("the web client's index.html has no </head>".to_owned()),
        };
        let mut rules =
            parse_headers(&std::fs::read_to_string(root.join("_headers")).unwrap_or_default());
        // What the web deployment adds to the file for its assets, whose
        // names change with their content.
        rules.push(Rule {
            pattern: "/assets/*".to_owned(),
            remove: Vec::new(),
            set: vec![(
                header::CACHE_CONTROL,
                HeaderValue::from_static("public, max-age=31536000, immutable"),
            )],
        });
        let call_page = root
            .join("public/element-call/index.html")
            .canonicalize()
            .ok();
        Ok(Self {
            root,
            rules,
            index: index.into_bytes(),
            call_page,
        })
    }

    /// The headers the rules give `path`.
    fn headers_for(&self, path: &str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        for rule in self.rules.iter().filter(|r| r.matches(path)) {
            for name in &rule.remove {
                headers.remove(name);
            }
            for (name, value) in &rule.set {
                headers.insert(name.clone(), value.clone());
            }
        }
        headers
    }

    /// The file under the root that `path` names, if any: never one outside
    /// it, whatever the path holds.
    fn file_for(&self, path: &str) -> Option<PathBuf> {
        let decoded = percent_encoding::percent_decode_str(path)
            .decode_utf8()
            .ok()?;
        let relative = Path::new(decoded.trim_start_matches('/'));
        if relative
            .components()
            .any(|c| !matches!(c, Component::Normal(_)))
        {
            return None;
        }
        let candidate = self.root.join(relative).canonicalize().ok()?;
        (candidate.starts_with(&self.root) && candidate.is_file()).then_some(candidate)
    }

    fn page(&self) -> Response<Body> {
        let mut response = Response::new(Body::from(self.index.clone()));
        *response.headers_mut() = self.headers_for("/index.html");
        let headers = response.headers_mut();
        headers.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("text/html; charset=utf-8"),
        );
        // A new version of the server serves a new page at once.
        headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        response
    }

    /// Element Call's page with `head` first in its `<head>`, or an error:
    /// never the page without it.
    async fn call_page(&self, file: &Path, path: &str, head: &str) -> Response<Body> {
        let Ok(page) = tokio::fs::read_to_string(file).await else {
            return status(StatusCode::INTERNAL_SERVER_ERROR, "could not read the file");
        };
        let Some(at) = page.find("<head>").map(|at| at + "<head>".len()) else {
            return status(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Element Call's page has no <head>",
            );
        };
        let page = format!("{}{head}{}", &page[..at], &page[at..]);
        let mut response = Response::new(Body::from(page));
        *response.headers_mut() = self.headers_for(path);
        let headers = response.headers_mut();
        headers.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("text/html; charset=utf-8"),
        );
        // It holds a relay password, good for a day.
        headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        response
    }

    /// The answer to a `GET` of `path`. `call_head`, when calls go through
    /// the server, goes first in Element Call's page.
    pub async fn serve(&self, path: &str, call_head: Option<&str>) -> Response<Body> {
        if path == "/" || path == "/index.html" {
            return self.page();
        }
        match self.file_for(path) {
            Some(file) if call_head.is_some() && self.call_page.as_ref() == Some(&file) => {
                self.call_page(&file, path, call_head.unwrap_or_default())
                    .await
            }
            Some(file) => match tokio::fs::read(&file).await {
                Ok(bytes) => {
                    let mut response = Response::new(Body::from(bytes));
                    *response.headers_mut() = self.headers_for(path);
                    response.headers_mut().insert(
                        header::CONTENT_TYPE,
                        HeaderValue::from_static(content_type(&file)),
                    );
                    response
                }
                Err(_) => status(StatusCode::INTERNAL_SERVER_ERROR, "could not read the file"),
            },
            // An address of the app's router, which has no extension. A
            // missing file is a 404, as on the deployed client.
            None if !last_segment(path).contains('.') => self.page(),
            None => status(StatusCode::NOT_FOUND, "not found"),
        }
    }
}

fn last_segment(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or("")
}

pub fn status(code: StatusCode, text: &'static str) -> Response<Body> {
    let mut response = Response::new(Body::from(text));
    *response.status_mut() = code;
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

fn content_type(path: &Path) -> &'static str {
    let extension = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match extension.as_str() {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json",
        "webmanifest" => "application/manifest+json",
        "wasm" => "application/wasm",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "mp3" => "audio/mpeg",
        "ogg" | "oga" => "audio/ogg",
        "wav" => "audio/wav",
        "txt" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const HEADERS: &str = "# a comment\n/*\n  Content-Security-Policy: frame-ancestors 'none'\n  X-Frame-Options: DENY\n\n/web-build.json\n  Cache-Control: no-store\n/public/element-call/*\n  ! Content-Security-Policy\n  ! X-Frame-Options\n  Content-Security-Policy: frame-ancestors 'self'\n";

    fn web() -> (Web, PathBuf) {
        let dir =
            std::env::temp_dir().join(format!("dirac-server-web-{}", crate::auth::random_token()));
        std::fs::create_dir_all(dir.join("public/element-call")).unwrap();
        std::fs::write(
            dir.join("index.html"),
            "<html><head><title>D</title></head><body></body></html>",
        )
        .unwrap();
        std::fs::write(dir.join("_headers"), HEADERS).unwrap();
        std::fs::write(dir.join("web-build.json"), "{}").unwrap();
        std::fs::write(
            dir.join("public/element-call/index.html"),
            "<html><head><script src=\"./legacy-jwt.js\"></script></head></html>",
        )
        .unwrap();
        std::fs::write(dir.parent().unwrap().join("outside-dirac-web.txt"), "no").unwrap();
        (Web::load(&dir, Calls::Off).unwrap(), dir)
    }

    #[tokio::test]
    async fn rules_apply_in_order() {
        let (web, dir) = web();
        let page = web.serve("/", None).await;
        assert_eq!(page.headers()["x-frame-options"], "DENY");
        assert_eq!(page.headers()["cache-control"], "no-store");
        let call = web.serve("/public/element-call/index.html", None).await;
        assert_eq!(
            call.headers()["content-security-policy"],
            "frame-ancestors 'self'"
        );
        assert!(call.headers().get("x-frame-options").is_none());
        let build = web.serve("/web-build.json", None).await;
        assert_eq!(build.headers()["cache-control"], "no-store");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn the_page_says_who_serves_it_and_takes_the_routers_addresses() {
        let (web, dir) = web();
        let page = web.serve("/@someone:example.org/home/", None).await;
        let body = axum::body::to_bytes(page.into_body(), 1 << 20)
            .await
            .unwrap();
        let body = String::from_utf8(body.to_vec()).unwrap();
        assert!(body.contains(HOST_META));
        assert!(body.find(HOST_META).unwrap() < body.find("</head>").unwrap());
        assert!(body.contains(r#"<meta name="dirac-calls" content="off" />"#));
        assert_eq!(
            web.serve("/missing.js", None).await.status(),
            StatusCode::NOT_FOUND
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn the_browser_contacts_this_server_only() {
        let page = own_origin_policy(Some("https://dirac.example.org"), "/", CallFrame::Relayed);
        assert!(page.starts_with(
            "connect-src 'self' blob: data: wss://dirac.example.org; webrtc 'block'; "
        ));
        for directive in [
            "img-src 'self' data: blob:",
            "media-src 'self' data: blob:",
            "font-src 'self' data:",
            "frame-src 'self'",
            "worker-src 'self' blob:",
            "form-action 'self'",
        ] {
            assert!(page.contains(directive), "{directive}");
        }
        let plain = own_origin_policy(Some("http://127.0.0.1:8787"), "/", CallFrame::Off);
        assert!(plain.starts_with("connect-src 'self' blob: data: ws://127.0.0.1:8787; "));
        let call = "/public/element-call/index.html";
        // Calls off: the frame neither connects elsewhere nor uses WebRTC.
        assert!(
            own_origin_policy(None, call, CallFrame::Off)
                .starts_with("connect-src 'self' blob: data:; webrtc 'block'; ")
        );
        // Relayed (direct or relay): the frame connects to the server only,
        // and may use WebRTC for the call's media.
        let relayed = own_origin_policy(None, call, CallFrame::Relayed);
        assert!(
            relayed.starts_with("connect-src 'self' blob: data:; ") && !relayed.contains("webrtc")
        );
        assert!(relayed.contains("img-src 'self' data: blob:"));
        // Open: the frame reaches the call service and the SFU itself.
        let open = own_origin_policy(None, call, CallFrame::Open);
        assert!(!open.contains("connect-src") && !open.contains("webrtc"));
        assert!(own_origin_policy(None, "/", CallFrame::Open).contains("webrtc 'block'"));
    }

    #[tokio::test]
    async fn the_call_page_starts_with_what_the_server_puts_there() {
        let (web, dir) = web();
        let head = "<script src=\"/_dirac/call-relay.js\"></script>";
        for path in [
            "/public/element-call/index.html",
            "/public/element-call/%69ndex.html",
            "/public/element-call/./index.html",
        ] {
            let page = web.serve(path, Some(head)).await;
            if page.status() == StatusCode::NOT_FOUND {
                continue;
            }
            assert_eq!(page.headers()["cache-control"], "no-store", "{path}");
            let body = axum::body::to_bytes(page.into_body(), 1 << 20)
                .await
                .unwrap();
            let body = String::from_utf8(body.to_vec()).unwrap();
            assert!(
                body.starts_with(&format!(
                    "<html><head>{head}<script src=\"./legacy-jwt.js\">"
                )),
                "{path}: {body}"
            );
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn nothing_outside_the_root_is_served() {
        let (web, dir) = web();
        for path in [
            "/../outside-dirac-web.txt",
            "/%2e%2e/outside-dirac-web.txt",
            "/public/../../outside-dirac-web.txt",
        ] {
            assert_eq!(
                web.serve(path, None).await.status(),
                StatusCode::NOT_FOUND,
                "{path}"
            );
        }
        std::fs::remove_dir_all(dir).unwrap();
    }
}
