//! The built web client, served as the deployed web client is: the headers
//! its `_headers` file gives every path (the same Content Security Policy),
//! assets kept forever, and every other address answered with the app's
//! page, whose router reads it.

use std::{
    path::{Component, Path, PathBuf},
    sync::Arc,
};

use axum::{
    body::Body,
    http::{HeaderMap, HeaderName, HeaderValue, Response, StatusCode, header},
};

use crate::config::Calls;

/// What tells the page it is served by this server.
pub const HOST_META: &str = r#"<meta name="dirac-host" content="server" />"#;
/// What tells the page it is a browser tab of the desktop app.
pub const DESKTOP_META: &str = r#"<meta name="dirac-host" content="desktop" />"#;

/// The policy of an answer that is no page of this server's own: opened as
/// one, it runs and loads nothing, belongs to no origin and is never framed.
pub const NO_PAGE: &str = "default-src 'none'; sandbox; frame-ancestors 'none'";

/// Element Call's page, from the root of the web client.
const CALL_PAGE: &str = "public/element-call/index.html";

/// The files of a web client held elsewhere than in a folder (the desktop
/// app's own, built into it): the bytes of a path relative to its root.
pub type Assets = Arc<dyn Fn(&str) -> Option<Vec<u8>> + Send + Sync>;

enum Source {
    Folder(PathBuf),
    Assets(Assets),
}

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

/// The one definition of the policy every view of the client is sent with
/// (`web/page-policy.json`): the apps' window, the web client, and the pages
/// this server serves, here and in the desktop app's browser tabs. The pages
/// themselves get the web build's `_headers`, as the web client does; what a
/// host adds besides is an entry of that file, read from there.
const DEFINITION: &str = include_str!("../../../web/page-policy.json");

#[derive(serde::Deserialize)]
struct Definition {
    differences: Vec<Difference>,
}

#[derive(serde::Deserialize)]
struct Difference {
    hosts: Vec<String>,
    page: Option<String>,
    mode: Option<String>,
    directive: Option<String>,
    sources: Option<Vec<String>>,
    header: Option<String>,
    value: Option<String>,
}

fn definition() -> &'static Definition {
    static DEFINED: std::sync::OnceLock<Definition> = std::sync::OnceLock::new();
    DEFINED.get_or_init(|| {
        serde_json::from_str(DEFINITION).expect("web/page-policy.json is well formed (tested)")
    })
}

/// Which host of the definition this server is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Host {
    /// A Dirac server.
    Server,
    /// The desktop app's browser tabs.
    DesktopTab,
}

impl Host {
    fn name(self) -> &'static str {
        match self {
            Host::Server => "server",
            Host::DesktopTab => "desktopTab",
        }
    }
}

/// The headers this host adds to every answer, beside the page's own.
pub fn host_headers(host: Host) -> Vec<(HeaderName, HeaderValue)> {
    definition()
        .differences
        .iter()
        .filter(|entry| entry.hosts.iter().any(|h| h == host.name()))
        .filter_map(|entry| {
            Some((
                HeaderName::try_from(entry.header.as_deref()?).ok()?,
                HeaderValue::try_from(entry.value.as_deref()?).ok()?,
            ))
        })
        .collect()
}

/// The policy this host sends beside the web client's own with `path`, as
/// the definition names it, if any. A Dirac server's pages connect to the
/// server alone, so that the browser never asks the homeserver: everything
/// an account does goes through the server. Element Call's frame is as its
/// owner's call mode `frame` makes it: with calls relayed, its requests go
/// through this host (which the frame's script holds it to); with calls
/// off, it neither connects elsewhere nor uses WebRTC; open, it reaches the
/// call service itself. `origin` is the host's, for its WebSocket.
pub fn host_policy(
    host: Host,
    origin: Option<&str>,
    path: &str,
    frame: CallFrame,
) -> Option<String> {
    let (page, mode) = if path.starts_with("/public/element-call/") {
        let mode = match frame {
            CallFrame::Off => "off",
            CallFrame::Relayed => "relayed",
            CallFrame::Open => "open",
        };
        ("call", Some(mode))
    } else {
        ("app", None)
    };
    let socket = origin.and_then(|origin| {
        origin
            .strip_prefix("https://")
            .map(|host| format!("wss://{host}"))
            .or_else(|| {
                origin
                    .strip_prefix("http://")
                    .map(|host| format!("ws://{host}"))
            })
    });
    let directives: Vec<String> = definition()
        .differences
        .iter()
        .filter(|entry| {
            entry.hosts.iter().any(|h| h == host.name())
                // The web build's `_headers` already has what the web
                // client is sent: a host adds only its own entries.
                && !entry.hosts.iter().any(|h| h == "web")
                && entry.page.as_deref() == Some(page)
                && entry.mode.as_deref() == mode
        })
        .filter_map(|entry| {
            let sources = entry
                .sources
                .as_ref()?
                .iter()
                .filter_map(|source| match source.as_str() {
                    "$socket" => socket.clone(),
                    other => Some(other.to_owned()),
                })
                .collect::<Vec<_>>();
            Some(format!(
                "{} {}",
                entry.directive.as_deref()?,
                sources.join(" ")
            ))
        })
        .collect();
    (!directives.is_empty()).then(|| directives.join("; "))
}

pub struct Web {
    source: Source,
    rules: Vec<Rule>,
    /// The app's page, with [`HOST_META`] or [`DESKTOP_META`] in it.
    index: Vec<u8>,
    /// Element Call's page, where it is.
    call_page: Option<PathBuf>,
}

impl Web {
    /// The web client built into the folder `root` (`web/dist`), its page
    /// saying who serves it and what calls may do (`calls`).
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
        let headers = std::fs::read_to_string(root.join("_headers")).unwrap_or_default();
        Self::make(Source::Folder(root), &page, &headers, HOST_META, calls)
    }

    /// The web client in `assets`, for the desktop app's browser tabs.
    pub fn from_assets(assets: Assets, calls: Calls) -> Result<Self, String> {
        let page = assets("index.html")
            .and_then(|bytes| String::from_utf8(bytes).ok())
            .ok_or_else(|| "the app has no index.html".to_owned())?;
        let headers = assets("_headers")
            .and_then(|bytes| String::from_utf8(bytes).ok())
            .unwrap_or_default();
        Self::make(Source::Assets(assets), &page, &headers, DESKTOP_META, calls)
    }

    fn make(
        source: Source,
        page: &str,
        headers: &str,
        meta: &str,
        calls: Calls,
    ) -> Result<Self, String> {
        let index = match page.find("</head>") {
            Some(at) => format!(
                "{}{meta}\n<meta name=\"dirac-calls\" content=\"{}\" />\n{}",
                &page[..at],
                calls.name(),
                &page[at..]
            ),
            None => return Err("the web client's index.html has no </head>".to_owned()),
        };
        let mut rules = parse_headers(headers);
        // What the web deployment adds to the file for its assets, whose
        // names change with their content.
        rules.push(Rule {
            pattern: "/static/*".to_owned(),
            remove: Vec::new(),
            set: vec![(
                header::CACHE_CONTROL,
                HeaderValue::from_static("public, max-age=31536000, immutable"),
            )],
        });
        // Element Call's page, as `read` names it: the file itself in a
        // folder, so that no other path to it is served without what the
        // server puts first in it.
        let call_page = match &source {
            Source::Folder(root) => root.join(CALL_PAGE).canonicalize().ok(),
            Source::Assets(assets) => assets(CALL_PAGE).map(|_| PathBuf::from(CALL_PAGE)),
        };
        Ok(Self {
            source,
            rules,
            index: index.into_bytes(),
            call_page,
        })
    }

    /// The bytes of a file of the web client, by its path from the root.
    pub fn file(&self, relative: &str) -> Option<Vec<u8>> {
        match &self.source {
            Source::Folder(root) => std::fs::read(root.join(relative)).ok(),
            Source::Assets(assets) => assets(relative),
        }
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

    /// The path under the root that `path` names, if it can name one:
    /// never one outside it, whatever the path holds.
    fn relative(path: &str) -> Option<PathBuf> {
        let decoded = percent_encoding::percent_decode_str(path)
            .decode_utf8()
            .ok()?;
        let relative = PathBuf::from(decoded.trim_start_matches('/'));
        if relative.as_os_str().is_empty()
            || relative
                .components()
                .any(|c| !matches!(c, Component::Normal(_)))
        {
            return None;
        }
        Some(relative)
    }

    /// The file under the root that `path` names, if any, and its name: the
    /// file itself in a folder, its path among the assets.
    async fn read(&self, path: &str) -> Option<Result<(Vec<u8>, PathBuf), ()>> {
        let relative = Self::relative(path)?;
        match &self.source {
            Source::Folder(root) => {
                let candidate = root.join(&relative).canonicalize().ok()?;
                if !(candidate.starts_with(root) && candidate.is_file()) {
                    return None;
                }
                Some(
                    tokio::fs::read(&candidate)
                        .await
                        .map(|b| (b, candidate))
                        .map_err(|_| ()),
                )
            }
            Source::Assets(assets) => {
                let name = relative.to_str()?.replace('\\', "/");
                assets(&name).map(|bytes| Ok((bytes, relative)))
            }
        }
    }

    /// The app's page, with `head` first in its `<head>`.
    fn page(&self, head: Option<&str>) -> Response<Body> {
        let mut page = self.index.clone();
        if let Some(head) = head
            && let Some(at) = page.windows(6).position(|w| w == b"<head>")
        {
            page.splice(at + 6..at + 6, head.bytes());
        }
        let mut response = Response::new(Body::from(page));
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
    fn call_page(&self, bytes: Vec<u8>, path: &str, head: &str) -> Response<Body> {
        let Ok(page) = String::from_utf8(bytes) else {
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

    /// The answer to a `GET` of `path`. `page_head`, if any, goes first in
    /// the app's page. `call_head`, when calls go through
    /// the server, goes first in Element Call's page.
    pub async fn serve(
        &self,
        path: &str,
        page_head: Option<&str>,
        call_head: Option<&str>,
    ) -> Response<Body> {
        if path == "/" || path == "/index.html" {
            return self.page(page_head);
        }
        match self.read(path).await {
            Some(Ok((bytes, file))) => match call_head {
                Some(head) if self.call_page.as_ref() == Some(&file) => {
                    self.call_page(bytes, path, head)
                }
                _ => {
                    let mut response = Response::new(Body::from(bytes));
                    *response.headers_mut() = self.headers_for(path);
                    response.headers_mut().insert(
                        header::CONTENT_TYPE,
                        HeaderValue::from_static(content_type(&file)),
                    );
                    response
                }
            },
            Some(Err(())) => status(StatusCode::INTERNAL_SERVER_ERROR, "could not read the file"),
            // A missing file is a 404 that nobody keeps; any other address is one of the app's router.
            None if names_file(path) => status(StatusCode::NOT_FOUND, "not found"),
            None => self.page(page_head),
        }
    }
}

/// The folders of the web client with nothing but files in them, `assets`
/// those of earlier versions.
const FOLDERS: [&str; 6] = ["assets", "folds", "legal", "pdfjs", "public", "static"];

/// Whether `path` names a file, and so is never an address of the app's
/// router.
fn names_file(path: &str) -> bool {
    path.split('/')
        .nth(1)
        .is_some_and(|folder| FOLDERS.contains(&folder))
        || path
            .rsplit('/')
            .next()
            .is_some_and(|name| name.contains('.'))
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
        let page = web.serve("/", None, None).await;
        assert_eq!(page.headers()["x-frame-options"], "DENY");
        assert_eq!(page.headers()["cache-control"], "no-store");
        let call = web
            .serve("/public/element-call/index.html", None, None)
            .await;
        assert_eq!(
            call.headers()["content-security-policy"],
            "frame-ancestors 'self'"
        );
        assert!(call.headers().get("x-frame-options").is_none());
        let build = web.serve("/web-build.json", None, None).await;
        assert_eq!(build.headers()["cache-control"], "no-store");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn the_page_says_who_serves_it_and_takes_the_routers_addresses() {
        let (web, dir) = web();
        let page = web.serve("/@someone:example.org/home/", None, None).await;
        let body = axum::body::to_bytes(page.into_body(), 1 << 20)
            .await
            .unwrap();
        let body = String::from_utf8(body.to_vec()).unwrap();
        assert!(body.contains(HOST_META));
        assert!(body.find(HOST_META).unwrap() < body.find("</head>").unwrap());
        assert!(body.contains(r#"<meta name="dirac-calls" content="off" />"#));
        assert_eq!(
            web.serve("/missing.js", None, None).await.status(),
            StatusCode::NOT_FOUND
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn a_missing_file_is_never_answered_with_the_page() {
        let (web, dir) = web();
        std::fs::create_dir_all(dir.join("static")).unwrap();
        std::fs::write(dir.join("static/index-abcdefgh.js"), "1").unwrap();
        for path in ["/home", "/home/", "/login", "/staticky"] {
            let page = web.serve(path, None, None).await;
            assert_eq!(page.status(), StatusCode::OK, "{path}");
            assert_eq!(page.headers()["cache-control"], "no-store", "{path}");
            assert_eq!(
                page.headers()["content-type"],
                "text/html; charset=utf-8",
                "{path}"
            );
        }
        for path in [
            "/static/index-00000000.js",
            "/static/without-an-extension",
            "/static",
            "/static/",
            "/assets/without-an-extension",
            "/public/element-call/elsewhere",
            "/pdfjs/cmaps/missing",
            "/legal/missing",
            "/missing.js",
            "/home/missing.png",
        ] {
            let missing = web.serve(path, None, None).await;
            assert_eq!(missing.status(), StatusCode::NOT_FOUND, "{path}");
            assert_eq!(missing.headers()["cache-control"], "no-store", "{path}");
        }
        let there = web.serve("/static/index-abcdefgh.js", None, None).await;
        assert_eq!(
            there.headers()["cache-control"],
            "public, max-age=31536000, immutable"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_host_adds_only_what_the_definition_names() {
        // The app's pages: a server's connect to the server alone, so that the
        // browser never asks the homeserver; the desktop app's tabs are sent
        // the web client's policy alone, as its window is.
        for frame in [CallFrame::Off, CallFrame::Relayed, CallFrame::Open] {
            for path in ["/", "/index.html", "/home/", "/static/index.js"] {
                assert_eq!(
                    host_policy(Host::Server, Some("https://dirac.example.org"), path, frame)
                        .as_deref(),
                    Some("connect-src 'self' blob: data: wss://dirac.example.org"),
                    "{frame:?} {path}"
                );
                assert_eq!(
                    host_policy(
                        Host::DesktopTab,
                        Some("http://dirac-a.localhost:1"),
                        path,
                        frame
                    ),
                    None,
                    "{frame:?} {path}"
                );
            }
        }
        for host in [Host::Server, Host::DesktopTab] {
            assert!(host_headers(host).is_empty(), "{host:?}");
        }
        let call = "/public/element-call/index.html";
        // Calls off: the frame neither connects elsewhere nor uses WebRTC.
        assert_eq!(
            host_policy(
                Host::Server,
                Some("http://127.0.0.1:8787"),
                call,
                CallFrame::Off
            )
            .as_deref(),
            Some("connect-src 'self' blob: data: ws://127.0.0.1:8787; webrtc 'block'")
        );
        // Relayed: the frame connects through the server, and may use WebRTC.
        for host in [Host::Server, Host::DesktopTab] {
            assert_eq!(
                host_policy(
                    host,
                    Some("https://dirac.example.org"),
                    call,
                    CallFrame::Relayed
                )
                .as_deref(),
                Some("connect-src 'self' blob: data: wss://dirac.example.org")
            );
        }
        // Open: the frame reaches the call service and the SFU itself.
        assert_eq!(host_policy(Host::Server, None, call, CallFrame::Open), None);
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
            let page = web.serve(path, None, Some(head)).await;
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
                web.serve(path, None, None).await.status(),
                StatusCode::NOT_FOUND,
                "{path}"
            );
        }
        std::fs::remove_dir_all(dir).unwrap();
    }
}
