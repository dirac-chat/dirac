//! The message search index of the Dirac backend.
//!
//! [`model`] is what goes in and what is asked, [`text`] how text becomes
//! words, and [`store`] the index itself on SQLite. The backend runs the
//! store in its own process on native hosts; on the web it runs in a worker
//! of its own, which holds the browser's file handle, and the backend sends
//! it the same [`model::Op`]s.

pub mod model;
pub mod text;

/// In the error of opening an index a newer version of the app wrote, which
/// this one cannot read.
pub const NEWER: &str = "written by a newer version of the app";

/// In the error of opening an index whose file SQLite cannot read: it is not
/// a database, or not one the key given opens, or it is damaged. Any other
/// failure to open says nothing about what is stored.
pub const UNREADABLE: &str = "the search index's file cannot be read";

/// The directory, in a browser's private file system, of the search index
/// of the login whose stores are at `location` (a web host's
/// `store_location`): `.dirac-search/<slot>` for a session from before each
/// login had stores of its own (`dirac-<slot>`), and
/// `.dirac-search/~<slot>.<name>`, both in hexadecimal, for a login's
/// (`dirac-<slot>:<name>`). No two locations share one, and a login's never
/// is a session's from before. The index's worker opens no other, and its
/// Web Lock is named after it (`web_lock`).
pub fn web_directory(location: &str) -> String {
    let rest = location.strip_prefix("dirac-").unwrap_or(location);
    match rest.split_once(':') {
        None => format!("{WEB_ROOT}/{rest}"),
        Some((slot, name)) => format!("{WEB_ROOT}/{}", web_login_name(slot, name)),
    }
}

/// The name of a login's index directory under [`WEB_ROOT`]: see
/// [`web_directory`]. Those of a slot start with [`web_slot_prefix`].
fn web_login_name(slot: &str, name: &str) -> String {
    format!("{}{}", web_slot_prefix(slot), hex(name))
}

/// How the index directories of the logins of the account in `slot` start
/// under [`WEB_ROOT`].
pub fn web_slot_prefix(slot: &str) -> String {
    format!("~{}.", hex(slot))
}

/// The directory of every index in a browser's private file system.
pub const WEB_ROOT: &str = ".dirac-search";

/// The exclusive Web Lock of the index in `directory` (`web_directory`):
/// held by whatever opens, replaces or deletes it, for as long as it does.
pub fn web_lock(directory: &str) -> String {
    format!("dirac-search-index:{directory}")
}

fn hex(text: &str) -> String {
    text.bytes().map(|byte| format!("{byte:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_location_has_a_directory_of_its_own() {
        assert_eq!(web_directory("dirac-one"), ".dirac-search/one");
        let login = web_directory("dirac-one:a1");
        assert_eq!(login, ".dirac-search/~6f6e65.6131");
        assert_ne!(login, web_directory("dirac-one:a2"));
        assert_ne!(login, web_directory("dirac-on:ea1"));
        assert!(login.starts_with(&format!("{WEB_ROOT}/{}", web_slot_prefix("one"))));
        assert!(
            !web_directory("dirac-two:a1")
                .starts_with(&format!("{WEB_ROOT}/{}", web_slot_prefix("one")))
        );
        assert_eq!(
            web_lock(&login),
            "dirac-search-index:.dirac-search/~6f6e65.6131"
        );
    }
}

#[cfg(feature = "store")]
pub mod store;

#[cfg(feature = "store")]
pub use store::{Index, Journal};
