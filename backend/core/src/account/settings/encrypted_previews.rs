//! Whether links in encrypted rooms may be looked up before anyone reads them.

use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering::SeqCst},
};

use dirac_protocol::settings::{AccountSettings, SettingKey, SettingsState};
use eyeball::Subscriber;

use super::Settings;

/// Whether the account's settings have previews of links in encrypted rooms
/// on. The homeserver learns of a link by the lookup, so only a yes that can
/// be read now counts: not one from before this run's first sync, nor one
/// that a sync has just brought news of.
#[derive(Clone)]
pub struct EncryptedPreviews {
    shown: Subscriber<AccountSettings>,
    arriving: Arc<AtomicUsize>,
}

impl EncryptedPreviews {
    pub fn are_on(&self) -> bool {
        // First, as it is taken back only once what came shows.
        if self.arriving.load(SeqCst) > 0 {
            return false;
        }
        let shown = self.shown.read();
        let private = &shown.account_private;
        private.settled
            && private.state == SettingsState::Together
            && private.values.get(SettingKey::EncryptedPreviews.name()) == Some(&true.into())
    }
}

impl Settings {
    /// For what goes by the previews of links in encrypted rooms, and may
    /// not hold the account.
    pub fn encrypted_previews(&self) -> EncryptedPreviews {
        EncryptedPreviews {
            shown: self.shown.subscribe(),
            arriving: self.arriving.clone(),
        }
    }
}
