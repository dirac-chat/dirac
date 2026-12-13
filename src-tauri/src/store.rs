//! The store this copy of the app came from, if it came from one. The store
//! updates it then: the app's own updater stays out of it, and Settings names
//! the store and opens it.

/// A store that installs the app and updates it.
#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Debug, PartialEq, Eq)]
pub struct Store {
    /// Its name, as Settings says it.
    pub name: &'static str,
    /// The address that opens its page of updates.
    pub updates: &'static str,
}

#[cfg(windows)]
static MICROSOFT: Store = Store {
    name: "Microsoft Store",
    updates: "ms-windows-store://downloadsandupdates",
};

/// The store this copy came from; `None` for every download of a release.
pub fn store() -> Option<&'static Store> {
    #[cfg(windows)]
    if crate::store_package::app_id().is_some() {
        return Some(&MICROSOFT);
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_build_that_no_store_installed_came_from_none() {
        assert_eq!(store(), None);
    }
}
