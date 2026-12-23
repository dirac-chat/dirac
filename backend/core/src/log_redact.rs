//! What the backend and the SDK log, with the person behind each entry of the
//! account's list of people blocked from mentioning it left out: an entry's
//! type ends in a digest of their Matrix ID
//! (`account::blocked_mentions`), which anyone holding a list of IDs can
//! match, and the SDK's request and event-handler diagnostics, and errors
//! that carry a request's address, name it in full. Only the prefix stays.
//!
//! The address of a request that failed, which names the homeserver, the
//! room or the person asked about and where the sync is, is left out too:
//! the HTTP client ends its error with it.

use std::{borrow::Cow, io};

/// The type's prefix, as `account::blocked_mentions::TYPE_PREFIX`.
const PREFIX: &str = "chat.dirac.blocked_mentions.v1.";
/// What takes a digest's place.
const HIDDEN: &str = "…";

/// What comes before a failed request's address in the HTTP client's error,
/// as text and as `Debug` gives it, and what ends the address there.
const ADDRESSES: [(&str, char); 2] = [("for url (", ')'), ("url: \"", '"')];

/// `line` with the digest after each occurrence of the prefix, and the
/// address of each request that failed, left out.
pub fn redact(line: &str) -> Cow<'_, str> {
    let mut line = without_digests(line);
    for (before, end) in ADDRESSES {
        if let Cow::Owned(shorter) = without_addresses(&line, before, end) {
            line = Cow::Owned(shorter);
        }
    }
    line
}

/// `line` with what stands between each `before` and the last `end` of the
/// same word left out: an address has no spaces, and may hold an `end`.
fn without_addresses<'a>(line: &'a str, before: &str, end: char) -> Cow<'a, str> {
    if !line.contains(before) {
        return Cow::Borrowed(line);
    }
    let mut out = String::with_capacity(line.len());
    let mut rest = line;
    while let Some(at) = rest.find(before) {
        let after = at + before.len();
        out.push_str(&rest[..after]);
        out.push_str(HIDDEN);
        rest = &rest[after..];
        let word = rest.find(char::is_whitespace).unwrap_or(rest.len());
        rest = &rest[rest[..word].rfind(end).unwrap_or(word)..];
    }
    out.push_str(rest);
    Cow::Owned(out)
}

fn without_digests(line: &str) -> Cow<'_, str> {
    if !line.contains(PREFIX) {
        return Cow::Borrowed(line);
    }
    let mut out = String::with_capacity(line.len());
    let mut rest = line;
    while let Some(at) = rest.find(PREFIX) {
        let after = at + PREFIX.len();
        out.push_str(&rest[..after]);
        rest = &rest[after..];
        let digest = rest.bytes().take_while(u8::is_ascii_hexdigit).count();
        if digest > 0 {
            out.push_str(HIDDEN);
            rest = &rest[digest..];
        }
    }
    out.push_str(rest);
    Cow::Owned(out)
}

/// A writer that leaves the digests out of what goes through it: give
/// `|| Redacting(std::io::stderr())` as the log's writer. The log formats
/// each event whole and writes it at once, which this takes as one piece.
pub struct Redacting<W>(pub W);

impl<W: io::Write> io::Write for Redacting<W> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        match std::str::from_utf8(buf) {
            Ok(text) => self.0.write_all(redact(text).as_bytes())?,
            Err(_) => self.0.write_all(buf)?,
        }
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        self.0.flush()
    }
}

#[cfg(test)]
mod tests {
    use std::io::Write as _;

    use super::*;

    #[test]
    fn the_digest_of_a_blocked_person_is_left_out() {
        let digest = format!("{PREFIX}{}", "0a1b2c3d4e5f6789".repeat(4));
        let line = format!(
            "DEBUG send{{uri=\"https://hs/_matrix/client/v3/user/@me:hs/account_data/{digest}\"}}: \
             handler{{event_type=\"{digest}\"}} error sending request for url \
             (https://hs/_matrix/client/v3/user/@me:hs/account_data/{digest}?x=1)\n"
        );
        let mut written = Vec::new();
        Redacting(&mut written).write_all(line.as_bytes()).unwrap();
        let written = String::from_utf8(written).unwrap();
        let hash = digest.strip_prefix(PREFIX).unwrap();
        assert!(!written.contains(hash), "{written}");
        assert_eq!(
            written.matches("chat.dirac.blocked_mentions.v1.…").count(),
            2
        );
        assert!(written.ends_with("for url (…)\n"));
        assert_eq!(redact("nothing here"), "nothing here");
    }

    /// The log says why a request failed, not where it went.
    #[tokio::test]
    async fn the_address_of_a_failed_request_is_left_out() {
        use matrix_sdk::reqwest;

        let address = "http://127.0.0.1:1/rooms/!room(1):example.org/messages?from=t1";
        let error = reqwest::get(address).await.unwrap_err();
        for line in [
            format!("INFO a request got no answer error={error}: refused\n"),
            format!("WARN could not load error={error:?}\n"),
        ] {
            assert!(line.contains("example.org"), "{line}");
            let written = redact(&line);
            assert!(!written.contains("example.org"), "{written}");
            assert!(!written.contains("from=t1"), "{written}");
            assert!(written.contains('…'), "{written}");
        }
        let line = format!("INFO error={error}: refused\n");
        assert!(redact(&line).ends_with("for url (…): refused\n"));
        let twice = "for url (https://a.example/x) then for url (https://b.example/y)";
        assert_eq!(redact(twice), "for url (…) then for url (…)");
    }
}
