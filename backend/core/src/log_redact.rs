//! What the backend and the SDK log, with the person behind each entry of the
//! account's list of people blocked from mentioning it left out: an entry's
//! type ends in a digest of their Matrix ID
//! (`account::blocked_mentions`), which anyone holding a list of IDs can
//! match, and the SDK's request and event-handler diagnostics, and errors
//! that carry a request's address, name it in full. Only the prefix stays.

use std::{borrow::Cow, io};

/// The type's prefix, as `account::blocked_mentions::TYPE_PREFIX`.
const PREFIX: &str = "chat.dirac.blocked_mentions.v1.";
/// What takes a digest's place.
const HIDDEN: &str = "…";

/// `line` with the digest after each occurrence of the prefix left out.
pub fn redact(line: &str) -> Cow<'_, str> {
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
            3
        );
        assert!(written.ends_with("…?x=1)\n"));
        assert_eq!(redact("nothing here"), "nothing here");
    }
}
