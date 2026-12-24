//! Shared HTTP helpers for serving Matrix media on native hosts
//! (`dirac-host-tauri` and `dirac-host-server`): address parsing, `Range`
//! parsing, media type sniffing, and failure-status mapping.

use std::collections::HashMap;

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use dirac_protocol::{BackendError, ErrorCode};
use matrix_sdk::{
    media::{MediaFormat, MediaRequestParameters, MediaThumbnailSettings},
    ruma::{
        MxcUri, OwnedMxcUri, UInt,
        events::room::{EncryptedFile, MediaSource},
        media::Method as ResizeMethod,
    },
};
use percent_encoding::percent_decode_str;

use crate::MediaOwner;

/// The server name the SDK's send queue gives the files of attachments it has
/// not uploaded yet.
pub const QUEUED_MEDIA_SERVER: &str = "send-queue.localhost";

/// What a Matrix media address asks for.
#[derive(Debug)]
pub struct MediaUrl {
    pub account: String,
    pub request: MediaRequestParameters,
    /// The most of the body the page wants read (`within`): a preview, such
    /// as a tile of the gallery strip, is skipped rather than read whole
    /// when the file is larger.
    pub within: Option<u64>,
    /// Only so many of the first bytes are wanted (`head`), at most
    /// [`HEAD_MOST`]: what tells whether a picture moves, and its first
    /// frame. The homeserver's transfer ends there, and nothing is kept.
    pub head: Option<usize>,
    /// The name of a download, which streams the whole file as an attachment
    /// on the server host.
    pub download: Option<String>,
    /// What the page shows the media for (`room`, `event`), noted once they
    /// are served so that the media cache drops them when that event is
    /// deleted or the room left.
    pub owner: Option<MediaOwner>,
    /// A picture an emoji or sticker pack offers (`pack`): it is the pack's
    /// as well, so it is served also after a message that held it, a sticker
    /// sent from that pack, was deleted.
    pub pack: bool,
    /// Only what this device keeps is wanted (`kept`): the
    /// homeserver is not asked, and a file that is not kept is a 404.
    pub kept: bool,
}

/// The most first bytes of a file that are answered (`head`). A look at
/// whether a picture moves asks for 64 KiB; the first frame of a moving one
/// too large to load needs more.
pub const HEAD_MOST: usize = 2 * 1024 * 1024;

/// The `mxc://` address of a media source.
pub fn mxc_of(source: &MediaSource) -> &MxcUri {
    match source {
        MediaSource::Plain(uri) => uri,
        MediaSource::Encrypted(file) => &file.url,
    }
}

/// Whether this is the file of an attachment the send queue holds.
pub fn is_queued(source: &MediaSource) -> bool {
    matches!(
        source,
        MediaSource::Plain(mxc)
            if mxc.server_name().is_ok_and(|server| server.as_str() == QUEUED_MEDIA_SERVER)
    )
}

fn query_pairs(query: &str) -> impl Iterator<Item = (String, String)> + '_ {
    query.split('&').filter(|p| !p.is_empty()).map(|pair| {
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        let decode = |s: &str| {
            percent_decode_str(&s.replace('+', " "))
                .decode_utf8_lossy()
                .into_owned()
        };
        (decode(key), decode(value))
    })
}

fn dimension(value: Option<&String>) -> Result<UInt, String> {
    let value = value.ok_or("a thumbnail needs a width and a height")?;
    let number: f64 = value
        .parse()
        .map_err(|_| format!("not a dimension: {value}"))?;
    if !number.is_finite() {
        return Err(format!("not a dimension: {value}"));
    }
    UInt::new(number.round().clamp(1.0, 10_000.0) as u64)
        .ok_or_else(|| format!("not a dimension: {value}"))
}

/// Reads a Matrix media address from its path (after the host prefix) and
/// query string.
pub fn parse(path: &str, query: Option<&str>) -> Result<MediaUrl, String> {
    let segments: Vec<String> = path
        .trim_start_matches('/')
        .split('/')
        .map(|s| percent_decode_str(s).decode_utf8_lossy().into_owned())
        .collect();
    let [account, kind, server, media_id] = segments.as_slice() else {
        return Err(format!("not a media address: {path}"));
    };
    if account.is_empty() || server.is_empty() || media_id.is_empty() {
        return Err(format!("not a media address: {path}"));
    }
    let mxc = OwnedMxcUri::from(format!("mxc://{server}/{media_id}"));
    if !mxc.is_valid() {
        return Err(format!("not a valid mxc address: {mxc}"));
    }
    let params: HashMap<String, String> = query_pairs(query.unwrap_or_default()).collect();
    let request = match kind.as_str() {
        "download" => MediaRequestParameters {
            source: MediaSource::Plain(mxc),
            format: MediaFormat::File,
        },
        "thumbnail" => {
            let method = match params.get("method").map(String::as_str) {
                Some("crop") => ResizeMethod::Crop,
                None | Some("scale") => ResizeMethod::Scale,
                Some(other) => return Err(format!("unknown resize method {other}")),
            };
            let mut settings = MediaThumbnailSettings::with_method(
                method,
                dimension(params.get("width"))?,
                dimension(params.get("height"))?,
            );
            settings.animated = params.get("animated").is_some_and(|v| v == "true");
            MediaRequestParameters {
                source: MediaSource::Plain(mxc),
                format: MediaFormat::Thumbnail(settings),
            }
        }
        "encrypted" => {
            let file = params.get("file").ok_or("encrypted media needs its file")?;
            let json = URL_SAFE_NO_PAD
                .decode(file.trim_end_matches('='))
                .map_err(|e| format!("the file is not base64url: {e}"))?;
            let file: EncryptedFile = serde_json::from_slice(&json)
                .map_err(|e| format!("the file is not an encrypted file: {e}"))?;
            // The address in the path is what the cache knows the file by;
            // it has to be the one the key belongs to.
            if file.url != mxc {
                return Err("the file belongs to another address".to_owned());
            }
            // With a size, a thumbnail: the one the pre-fetch made of the
            // picture, else the whole picture (no homeserver can make one).
            let format = if params.contains_key("width") || params.contains_key("height") {
                MediaFormat::Thumbnail(MediaThumbnailSettings::with_method(
                    ResizeMethod::Scale,
                    dimension(params.get("width"))?,
                    dimension(params.get("height"))?,
                ))
            } else {
                MediaFormat::File
            };
            MediaRequestParameters {
                source: MediaSource::Encrypted(Box::new(file)),
                format,
            }
        }
        other => return Err(format!("unknown kind of media {other}")),
    };
    let within = params
        .get("within")
        .map(|value| {
            value
                .parse::<u64>()
                .map_err(|_| format!("not a number of bytes: {value}"))
        })
        .transpose()?;
    let download = params.get("download").cloned();
    if download.is_some() && !matches!(request.format, MediaFormat::File) {
        return Err("only a whole file downloads".to_owned());
    }
    let head = params
        .get("head")
        .map(|value| match value.parse::<usize>() {
            Ok(bytes @ 1..=HEAD_MOST) => Ok(bytes),
            _ => Err(format!("not a number of first bytes: {value}")),
        })
        .transpose()?;
    if head.is_some() {
        if matches!(request.source, MediaSource::Encrypted(_)) {
            return Err("encrypted media has no head".to_owned());
        }
        if ["within", "download", "kept"]
            .iter()
            .any(|other| params.contains_key(*other))
        {
            return Err("a head is asked for by itself".to_owned());
        }
    }
    let owner = MediaOwner::from_query(
        params.get("room").map(String::as_str),
        params.get("event").map(String::as_str),
    );
    let set = |name: &str| params.get(name).is_some_and(|v| v == "true");
    let (pack, kept) = (set("pack"), set("kept"));
    Ok(MediaUrl {
        account: account.clone(),
        request,
        within,
        head,
        download,
        owner,
        pack,
        kept,
    })
}

/// The media type of a picture, a sound or a video, read from its first
/// bytes; `None` for anything else.
pub fn playable_type(body: &[u8]) -> Option<&'static str> {
    infer::get(body)
        .filter(|kind| {
            matches!(
                kind.matcher_type(),
                infer::MatcherType::Image | infer::MatcherType::Video | infer::MatcherType::Audio
            )
        })
        .map(|kind| kind.mime_type())
}

/// The media type and extension of a picture, read from its first bytes;
/// `None` for anything else.
pub fn picture_kind(head: &[u8]) -> Option<(&'static str, &'static str)> {
    infer::get(head)
        .filter(|kind| matches!(kind.matcher_type(), infer::MatcherType::Image))
        .map(|kind| (kind.mime_type(), kind.extension()))
}

/// How many of a file's first bytes [`picture_kind`] is told.
pub const PICTURE_HEAD: usize = 64;

/// What the user sees for a linked file that is not a picture.
pub const NOT_A_PICTURE: &str = "This link does not lead to a picture, so Dirac did not save it.";

/// The media type to answer with. Only pictures, sound and video say what
/// they are: anything else is plain bytes, never a page or a script.
pub fn content_type(body: &[u8]) -> &'static str {
    playable_type(body).unwrap_or("application/octet-stream")
}

/// The HTTP status a failed media fetch is answered with.
pub fn failure_status(error: &BackendError) -> u16 {
    match error.matrix.as_ref().map(|m| m.status) {
        Some(401 | 403) => 403,
        Some(429) => 429,
        // The homeserver refused: it has no such media, or none it will
        // give. Continuwuity answers a missing ID with 400 M_UNKNOWN.
        Some(400..500) => 404,
        _ if error.code == ErrorCode::NotFound => 404,
        _ => 502,
    }
}

/// The first byte range of a `Range` header, clamped to the body; `Err` when
/// it cannot be satisfied, `None` when it is not one this answers.
///
/// When `max_len` is `Some(max)`, a range that starts at a byte is cut to at
/// most `max` bytes; a suffix range (`bytes=-N`) is cut the same way only
/// when `cap_suffix` is true. Numbers are read as 64-bit, like webviews read
/// them, whatever the width of `usize`.
pub fn byte_range(
    header: &str,
    len: usize,
    max_len: Option<usize>,
    cap_suffix: bool,
) -> Option<Result<(usize, usize), ()>> {
    let spec = header.trim().strip_prefix("bytes=")?;
    let first = spec.split(',').next()?.trim();
    let (start, end) = first.split_once('-')?;
    if len == 0 {
        return Some(Err(()));
    }
    let total = len as u64;
    let last = total - 1;
    let cap = |start: u64, end: u64| match max_len {
        Some(max) if max > 0 => end.min(start.saturating_add(max as u64 - 1)),
        _ => end,
    };
    let (start, end) = match (start.trim(), end.trim()) {
        ("", "") => return Some(Err(())),
        // The last `n` bytes.
        ("", suffix) => {
            let n: u64 = suffix.parse().ok()?;
            if n == 0 {
                return Some(Err(()));
            }
            let start = total.saturating_sub(n);
            (start, if cap_suffix { cap(start, last) } else { last })
        }
        (start, end) => {
            let start: u64 = start.parse().ok()?;
            let end: u64 = if end.is_empty() {
                last
            } else {
                end.parse::<u64>().ok()?.min(last)
            };
            if start > end || start >= total {
                return Some(Err(()));
            }
            (start, cap(start, end))
        }
    };
    // Both are below `len` now, so they fit.
    Some(Ok((start as usize, end as usize)))
}

/// Whether a `Range` value is one of the forms whose answer reaches the page
/// as it is on Android: `bytes=N-` and `bytes=N-M`, which wry recognizes
/// (its pattern `bytes=\d+-\d*`, on the trimmed value) and keeps the
/// webview's skip off the body of, and `bytes=-N`, for which the webview
/// counts back from the end of the body it is given.
pub fn exact_range_form(header: &str) -> bool {
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    let Some((start, end)) = header
        .trim()
        .strip_prefix("bytes=")
        .and_then(|spec| spec.split_once('-'))
    else {
        return false;
    };
    (digits(start) && (end.is_empty() || digits(end))) || (start.is_empty() && digits(end))
}

#[cfg(test)]
mod tests {
    use dirac_protocol::MatrixErrorInfo;

    use super::*;

    #[test]
    fn parses_media_urls_and_rejects_invalid_ones() {
        let dl = parse("/%40a%3Aexample.org/download/example.org/abc", None).unwrap();
        assert_eq!(dl.account, "@a:example.org");
        assert_eq!(mxc_of(&dl.request.source).as_str(), "mxc://example.org/abc");
        assert!(!is_queued(&dl.request.source));

        let queued = parse(
            "/%40a%3Aexample.org/download/send-queue.localhost/abc",
            None,
        )
        .unwrap();
        assert!(is_queued(&queued.request.source));

        assert!(
            parse(
                "/%40a%3Aexample.org/thumbnail/example.org/abc",
                Some("width=NaN&height=64")
            )
            .is_err()
        );
        assert!(parse("/only/three/parts", None).is_err());
    }

    #[test]
    fn a_head_is_a_number_of_first_bytes_or_refused() {
        let file = "/%40a%3Ab.c/download/b.c/xyz";
        assert_eq!(parse(file, Some("head=65536")).unwrap().head, Some(65536));
        assert_eq!(parse(file, None).unwrap().head, None);
        let most = format!("head={HEAD_MOST}");
        assert_eq!(parse(file, Some(&most)).unwrap().head, Some(HEAD_MOST));
        for refused in [
            "head",
            "head=",
            "head=0",
            "head=-1",
            "head=64k",
            "head=2097153",
            "head=64&within=128",
            "head=64&kept=true",
            "head=64&download=a.gif",
        ] {
            assert!(parse(file, Some(refused)).is_err(), "{refused}");
        }
        let thumbnail = "/%40a%3Ab.c/thumbnail/b.c/xyz";
        let query = "width=800&height=600&animated=true&head=64";
        assert_eq!(parse(thumbnail, Some(query)).unwrap().head, Some(64));
    }

    #[test]
    fn sniffs_only_playable_types() {
        let png = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0];
        assert_eq!(playable_type(&png), Some("image/png"));
        assert_eq!(content_type(&png), "image/png");
        assert_eq!(playable_type(b"<html></html>"), None);
        assert_eq!(content_type(b"<html></html>"), "application/octet-stream");
    }

    #[test]
    fn maps_failure_statuses() {
        let matrix = |status| BackendError {
            code: ErrorCode::Matrix,
            message: String::new(),
            matrix: Some(MatrixErrorInfo {
                status,
                errcode: "M_UNKNOWN".to_owned(),
                retry_after_ms: None,
            }),
        };
        assert_eq!(failure_status(&matrix(401)), 403);
        assert_eq!(failure_status(&matrix(403)), 403);
        assert_eq!(failure_status(&matrix(429)), 429);
        assert_eq!(failure_status(&matrix(400)), 404);
        assert_eq!(failure_status(&matrix(404)), 404);
        assert_eq!(failure_status(&matrix(500)), 502);
        assert_eq!(failure_status(&BackendError::not_found("gone")), 404);
        assert_eq!(failure_status(&BackendError::internal("oops")), 502);
    }

    #[test]
    fn parses_and_caps_byte_ranges() {
        assert_eq!(byte_range("bytes=2-4", 10, None, false), Some(Ok((2, 4))));
        assert_eq!(byte_range("bytes=-3", 10, None, false), Some(Ok((7, 9))));
        assert_eq!(byte_range("bytes=0-", 10, Some(4), false), Some(Ok((0, 3))));
        assert_eq!(byte_range("bytes=-6", 10, Some(4), false), Some(Ok((4, 9))));
        assert_eq!(byte_range("bytes=-6", 10, Some(4), true), Some(Ok((4, 7))));
        assert_eq!(byte_range("bytes=10-", 10, None, false), Some(Err(())));
        assert_eq!(byte_range("bytes=0-1", 0, None, false), Some(Err(())));
        assert!(exact_range_form("bytes=0-10"));
        assert!(exact_range_form("bytes=-10"));
        assert!(!exact_range_form("bytes=0-10,20-30"));
    }
}
