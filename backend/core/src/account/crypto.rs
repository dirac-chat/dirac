//! End-to-end encryption: recovery of the account's secrets, resetting the
//! account's identity, and exporting and importing room keys.

use std::sync::{Arc, atomic::Ordering};

use dirac_protocol::{
    BackendError, ErrorCode,
    crypto::{
        EnableRecoveryParams, ExportKeysParams, ExportedKeys, ImportKeysParams, ImportedKeys,
        RecoverParams, RecoveryKey, ResetIdentityParams,
    },
};
use matrix_sdk::{
    BoxFuture,
    encryption::{
        CrossSigningResetAuthType, CrossSigningResetHandle, KeyExportError, RoomKeyImportError,
        recovery::RecoveryError, secret_storage::SecretStorageError,
    },
    ruma::{events::GlobalAccountDataEventType, serde::Raw},
};
use serde_json::{Value, json};

use super::{Active, uia::Refusal};
use crate::{
    conn::Asker,
    error::{Context, IntoBackendError, Result},
    host::Host,
};

pub(super) fn recovery_error(error: RecoveryError) -> BackendError {
    match error {
        RecoveryError::Sdk(error) => error.into_backend_error(),
        // What the user typed does not open the storage. Everything else in
        // this family is a server or account state the user cannot fix by
        // typing again.
        RecoveryError::SecretStorage(SecretStorageError::SecretStorageKey(_)) => {
            BackendError::new(ErrorCode::BadRequest, "wrong recovery key or passphrase")
        }
        // This device knew an older backup: acting on it would undo what
        // another device did.
        RecoveryError::BackupChangedElsewhere => BackendError::new(
            ErrorCode::BadRequest,
            "the key backup changed on another device; verify this device again \
             with your recovery key first",
        ),
        other => BackendError::internal(other.to_string()),
    }
}

fn import_error(error: RoomKeyImportError) -> BackendError {
    match error {
        // A file decrypts with its passphrase or not at all: a wrong
        // passphrase and a damaged file look the same.
        RoomKeyImportError::Export(KeyExportError::InvalidMac) => {
            BackendError::bad_request("wrong passphrase, or a damaged file")
        }
        RoomKeyImportError::Export(KeyExportError::KeyDerivation(error)) => {
            BackendError::internal(format!("deriving the file's key: {error}"))
        }
        RoomKeyImportError::Export(_) => BackendError::bad_request("not a key export file"),
        RoomKeyImportError::Io(error) => {
            BackendError::bad_request(format!("could not read the file: {error}"))
        }
        other => BackendError::internal(other.to_string()),
    }
}

/// The key derivation of a room key export, done by the host.
fn derivation(
    host: &Arc<dyn Host>,
    passphrase: String,
) -> impl FnOnce(Vec<u8>, u32) -> BoxFuture<'static, std::result::Result<Vec<u8>, String>> {
    let host = host.clone();
    move |salt, rounds| {
        Box::pin(async move { host.pbkdf2_sha512(&passphrase, &salt, rounds).await })
    }
}

/// The user's choice about the key backup, in any client: `m.key_backup`
/// (Matrix 1.19), or the unstable event before it, which the SDK reads.
const KEY_BACKUP: &str = "m.key_backup";
const BACKUP_DISABLED: &str = "m.org.matrix.custom.backup_disabled";

impl Active {
    pub(super) async fn recover(&self, params: RecoverParams) -> Result<()> {
        self.client
            .encryption()
            .recovery()
            // As typed: a passphrase is taken verbatim, and the SDK ignores
            // the spaces in a recovery key itself.
            .recover(&params.key)
            .await
            .map_err(recovery_error)
    }

    /// Sets recovery up, with a key backup unless the user turned the
    /// backup off, here or in another client. The SDK would otherwise make
    /// one and record the backup as turned on.
    pub(super) async fn enable_recovery(
        &self,
        params: EnableRecoveryParams,
    ) -> Result<RecoveryKey> {
        if self.backup_turned_off().await? {
            return self.recovery_without_backup(params.passphrase).await;
        }
        let recovery = self.client.encryption().recovery();
        let enable = recovery.enable();
        let recovery_key = match params.passphrase.as_deref() {
            Some(passphrase) => enable.with_passphrase(passphrase).await,
            None => enable.await,
        }
        .map_err(recovery_error)?;
        Ok(RecoveryKey { recovery_key })
    }

    /// Replaces the account's identity, then sets recovery up for the new
    /// one.
    ///
    /// The homeserver is asked to take the new identity first, and may want
    /// the password for it. Without the password, or with a wrong one, the
    /// command fails, nothing on the homeserver has changed, and the device
    /// keeps the old identity's keys (our SDK fork puts them back,
    /// see `backend/sdk`). Only once the new identity is there do the old
    /// key backup and recovery go, whose keys went with the old identity's
    /// secrets. If setting recovery up fails after that, the next call only
    /// tries recovery again.
    ///
    /// A call that waited for another one to reset the identity fails
    /// `cancelled`: the identity it was asked for is there, and a second
    /// reset would make the recovery key the first one returned useless.
    pub(super) async fn reset_identity(
        &self,
        params: ResetIdentityParams,
        asker: &Asker,
    ) -> Result<RecoveryKey> {
        let done_before = self.resets_done.load(Ordering::SeqCst);
        let mut new_identity_in_place = self.resetting.lock().await;
        if self.resets_done.load(Ordering::SeqCst) != done_before {
            return Err(BackendError::new(
                ErrorCode::Cancelled,
                "the identity was reset a moment ago, elsewhere",
            ));
        }
        if !*new_identity_in_place {
            self.replace_identity(asker).await?;
            *new_identity_in_place = true;
        }
        let recovery_key = async {
            self.sign_this_device().await?;
            self.recovery_for_new_identity(params.passphrase).await
        }
        .await
        .map_err(|mut error| {
            error.message = format!(
                "the new identity is in place, but setting up its recovery failed: {}",
                error.message
            );
            error
        })?;
        *new_identity_in_place = false;
        self.resets_done.fetch_add(1, Ordering::SeqCst);
        Ok(recovery_key)
    }

    /// The master key of the account's identity as the homeserver has it
    /// now, if the account has one.
    async fn master_key_on_homeserver(&self) -> Result<Option<String>> {
        let identity = self
            .client
            .encryption()
            .request_user_identity(&self.user_id)
            .await
            .context("asking for the account's identity")?;
        Ok(identity.and_then(|identity| {
            identity
                .master_key()
                .get_first_key()
                .map(|key| key.to_base64())
        }))
    }

    /// Has the homeserver take a new identity, whose keys this device holds.
    async fn replace_identity(&self, asker: &Asker) -> Result<()> {
        let encryption = self.client.encryption();
        // A device that has just started may still be setting its encryption
        // up, which would race with the reset.
        encryption.wait_for_e2ee_initialization_tasks().await;
        let before = self.master_key_on_homeserver().await;

        let handle = encryption
            .reset_cross_signing()
            .await
            .context("making the new identity")?;
        let failed = match handle {
            Some(handle) => match self.confirm_reset(&handle, asker).await {
                Ok(()) => None,
                Err(error) => {
                    // Our SDK fork keeps the new identity aside until the
                    // homeserver takes it. Canceling forgets it, unless an
                    // upload failed in a way the homeserver may still take
                    // it; the SDK then commits it once the homeserver serves
                    // it, after a restart too.
                    handle.cancel().await;
                    Some(error)
                }
            },
            None => None,
        };
        // Ask for the account's keys as they are now, and see that this device
        // holds the private half of them. They stay when a key query crosses
        // the reset, and our SDK fork keeps them also when the answer to one
        // arrives after the homeserver took the new identity (see
        // `backend/sdk`).
        let after = self.master_key_on_homeserver().await;
        if let Some(error) = failed {
            // What comes after the homeserver took the new identity can fail
            // as well, such as uploading this device's signature. The reset
            // has happened then, and recovery is next.
            let taken = matches!(
                (&before, &after),
                (Ok(before), Ok(Some(after))) if before.as_ref() != Some(after)
            );
            if !taken {
                return Err(error);
            }
            tracing::warn!(
                error = %error.message,
                "the homeserver took the new identity, but the reset failed after that"
            );
        } else if let Err(error) = &after {
            tracing::debug!(error = %error.message, "could not query the new identity");
        }
        if !encryption
            .cross_signing_status()
            .await
            .is_some_and(|status| status.is_complete())
        {
            // Nothing holds the new identity's keys, and only a new reset
            // gives the account an identity it can use again.
            return Err(BackendError::internal(
                "the homeserver took the new identity, but this device lost its keys; \
                 reset again",
            ));
        }
        Ok(())
    }

    /// Has this device signed by the new identity, if it is not already:
    /// the reset uploads the signature, but that can fail once the homeserver
    /// has the new identity.
    async fn sign_this_device(&self) -> Result<()> {
        let encryption = self.client.encryption();
        let device = encryption
            .get_own_device()
            .await
            .map_err(|error| {
                BackendError::internal(format!("reading this device's keys: {error}"))
            })?
            .ok_or_else(|| BackendError::internal("this device has no keys"))?;
        if device.is_cross_signed_by_owner() {
            return Ok(());
        }
        device.verify().await.map_err(|error| match error {
            matrix_sdk::encryption::identities::ManualVerifyError::Http(error) => {
                error.into_backend_error()
            }
            error => BackendError::internal(format!("signing this device: {error}")),
        })?;
        // The device's keys as the homeserver has them now, signature
        // included, which is what makes it count as verified here.
        encryption
            .request_user_identity(&self.user_id)
            .await
            .context("asking for this device's keys")?;
        Ok(())
    }

    /// Whether the user turned the key backup off, here or in another client.
    async fn backup_turned_off(&self) -> Result<bool> {
        let account = self.client.account();
        let fetch = |event_type: &'static str| {
            let account = account.clone();
            async move {
                Ok::<_, BackendError>(
                    account
                        .fetch_account_data(GlobalAccountDataEventType::from(event_type))
                        .await
                        .context("reading the key backup setting")?
                        .and_then(|raw| raw.deserialize_as::<Value>().ok()),
                )
            }
        };
        if let Some(enabled) = fetch(KEY_BACKUP)
            .await?
            .and_then(|content| content["enabled"].as_bool())
        {
            return Ok(!enabled);
        }
        Ok(fetch(BACKUP_DISABLED)
            .await?
            .is_some_and(|content| content["disabled"] == true))
    }

    /// Sets recovery up for the new identity, with a new key backup unless
    /// the user turned the backup off.
    async fn recovery_for_new_identity(&self, passphrase: Option<String>) -> Result<RecoveryKey> {
        if self.backup_turned_off().await? {
            return self.recovery_without_backup(passphrase).await;
        }
        self.recovery_with_new_backup(passphrase).await
    }

    /// Recovery that holds the identity's keys only. The SDK counts it as
    /// complete only while it reads the backup as turned off; the setting
    /// is written in its unstable form too, for clients that read only that.
    async fn recovery_without_backup(&self, passphrase: Option<String>) -> Result<RecoveryKey> {
        let content = Raw::new(&json!({ "disabled": true }))
            .context("writing the key backup setting")?
            .cast_unchecked();
        self.client
            .account()
            .set_account_data_raw(GlobalAccountDataEventType::from(BACKUP_DISABLED), content)
            .await
            .context("keeping the key backup off")?;
        let recovery = self.client.encryption().recovery();
        let reset = recovery.reset_key();
        let recovery_key = match passphrase.as_deref() {
            Some(passphrase) => reset.with_passphrase(passphrase).await,
            None => reset.await,
        }
        .map_err(recovery_error)?;
        Ok(RecoveryKey { recovery_key })
    }

    /// Deletes the old identity's key backup and sets recovery up anew.
    ///
    /// Another device of the account that starts in between makes a backup
    /// of its own when it finds none, which `enable` then refuses to replace:
    /// that one goes too, and recovery is tried again.
    async fn recovery_with_new_backup(&self, passphrase: Option<String>) -> Result<RecoveryKey> {
        const ATTEMPTS: usize = 3;
        let backups = self.client.encryption().backups();
        let mut attempt = 0;
        loop {
            attempt += 1;
            backups
                .disable_and_delete()
                .await
                .context("deleting the old key backup")?;
            let recovery = self.client.encryption().recovery();
            let enable = recovery.enable();
            let enabled = match passphrase.as_deref() {
                Some(passphrase) => enable.with_passphrase(passphrase).await,
                None => enable.await,
            };
            match enabled {
                Ok(recovery_key) => return Ok(RecoveryKey { recovery_key }),
                Err(RecoveryError::BackupExistsOnServer) if attempt < ATTEMPTS => {
                    tracing::info!("another device made a key backup during the reset");
                }
                Err(error) => return Err(recovery_error(error)),
            }
        }
    }

    /// Has the user answer the homeserver's questions before it takes the
    /// new identity.
    async fn confirm_reset(&self, handle: &CrossSigningResetHandle, asker: &Asker) -> Result<()> {
        let info = match handle.auth_type() {
            CrossSigningResetAuthType::Uiaa(info) => info.auth_info().clone(),
            CrossSigningResetAuthType::OAuth(_) => {
                return Err(BackendError::new(
                    ErrorCode::Unsupported,
                    "the homeserver wants the reset approved in the account's settings",
                ));
            }
        };
        self.uia(asker)
            .run_after(info, |auth| async move {
                match handle.auth(auth).await {
                    Ok(true) => Ok(()),
                    // Only this call uses the handle, so nothing else
                    // canceled the reset or completed it.
                    Ok(false) => Err(Refusal::Failed(BackendError::new(
                        ErrorCode::Cancelled,
                        "the reset was canceled",
                    ))),
                    Err(error) => Err(Refusal::from_sdk(error)),
                }
            })
            .await
    }

    pub(super) async fn export_keys(
        &self,
        params: ExportKeysParams,
        host: &Arc<dyn Host>,
    ) -> Result<ExportedKeys> {
        if params.passphrase.is_empty() {
            return Err(BackendError::bad_request("an export needs a passphrase"));
        }
        let encryption = self.client.encryption();
        if let Some(name) = params.save_as {
            let export = if host.derives_key_exports() {
                encryption
                    .export_room_keys_to_string_with(derivation(host, params.passphrase), |_| true)
                    .await
            } else {
                encryption
                    .export_room_keys_to_string(&params.passphrase, |_| true)
                    .await
            }
            .context("exporting the room keys")?;
            let saved = host
                .save_file(&name, export.into_bytes())
                .await
                .map_err(|error| BackendError::internal(format!("saving the export: {error}")))?;
            return Ok(ExportedKeys {
                data: None,
                saved: Some(saved),
            });
        }
        match params.path {
            #[cfg(not(target_family = "wasm"))]
            Some(path) => {
                encryption
                    .export_room_keys(path.into(), &params.passphrase, |_| true)
                    .await
                    .context("exporting the room keys")?;
                Ok(ExportedKeys {
                    data: None,
                    saved: None,
                })
            }
            #[cfg(target_family = "wasm")]
            Some(_) => Err(BackendError::new(
                ErrorCode::Unsupported,
                "this host has no file paths",
            )),
            None if host.derives_key_exports() => {
                let data = encryption
                    .export_room_keys_to_string_with(derivation(host, params.passphrase), |_| true)
                    .await
                    .context("exporting the room keys")?;
                Ok(ExportedKeys {
                    data: Some(data),
                    saved: None,
                })
            }
            None => {
                let data = encryption
                    .export_room_keys_to_string(&params.passphrase, |_| true)
                    .await
                    .context("exporting the room keys")?;
                Ok(ExportedKeys {
                    data: Some(data),
                    saved: None,
                })
            }
        }
    }

    /// Imports a key export, from the file the host was handed or from a
    /// path.
    pub(super) async fn import_keys(
        &self,
        params: ImportKeysParams,
        file: Option<Vec<u8>>,
        host: &Arc<dyn Host>,
    ) -> Result<ImportedKeys> {
        let encryption = self.client.encryption();
        let result = match (file, params.path) {
            (Some(data), _) => {
                let export = String::from_utf8(data)
                    .map_err(|_| BackendError::bad_request("not a key export file"))?;
                if host.derives_key_exports() {
                    encryption
                        .import_room_keys_from_string_with(
                            export,
                            derivation(host, params.passphrase),
                        )
                        .await
                } else {
                    encryption
                        .import_room_keys_from_string(export, &params.passphrase)
                        .await
                }
            }
            #[cfg(not(target_family = "wasm"))]
            (None, Some(path)) => {
                encryption
                    .import_room_keys(path.into(), &params.passphrase)
                    .await
            }
            #[cfg(target_family = "wasm")]
            (None, Some(_)) => {
                return Err(BackendError::new(
                    ErrorCode::Unsupported,
                    "this host has no file paths",
                ));
            }
            (None, None) => return Err(BackendError::bad_request("no file to import")),
        };
        let result = result.map_err(import_error)?;
        Ok(ImportedKeys {
            imported: result.imported_count.try_into().unwrap_or(u32::MAX),
            total: result.total_count.try_into().unwrap_or(u32::MAX),
        })
    }
}
