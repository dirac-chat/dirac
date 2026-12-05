//! The account's own profile.

use dirac_protocol::profile::{SetAvatarParams, SetDisplayNameParams};
use matrix_sdk::ruma::OwnedMxcUri;

use super::Active;
use crate::error::{Context, Result};

impl Active {
    /// Returns the name as the account now has it.
    pub(super) async fn set_display_name(
        &self,
        params: SetDisplayNameParams,
    ) -> Result<Option<String>> {
        let name = params.display_name.trim();
        let name = (!name.is_empty()).then_some(name);
        self.client
            .account()
            .set_display_name(name)
            .await
            .context("changing the display name")?;
        self.profile_asks.changed();
        Ok(name.map(str::to_owned))
    }

    /// Returns the avatar as the account now has it.
    pub(super) async fn set_avatar(&self, params: SetAvatarParams) -> Result<Option<String>> {
        let url = params
            .url
            .filter(|url| !url.is_empty())
            .map(OwnedMxcUri::from);
        self.client
            .account()
            .set_avatar_url(url.as_deref())
            .await
            .context("changing the avatar")?;
        self.profile_asks.changed();
        Ok(url.map(|url| url.to_string()))
    }
}
