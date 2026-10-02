//! End-to-end encryption: recovery of the account's secrets.

use dirac_protocol::{
    BackendError, ErrorCode,
    crypto::{EnableRecoveryParams, RecoverParams, RecoveryKey},
};
use matrix_sdk::encryption::{recovery::RecoveryError, secret_storage::SecretStorageError};

use super::Active;
use crate::error::{IntoBackendError, Result};

fn recovery_error(error: RecoveryError) -> BackendError {
    match error {
        RecoveryError::Sdk(error) => error.into_backend_error(),
        // What the user typed does not open the storage. Everything else in
        // this family is a server or account state the user cannot fix by
        // typing again.
        RecoveryError::SecretStorage(SecretStorageError::SecretStorageKey(_)) => {
            BackendError::new(ErrorCode::BadRequest, "wrong recovery key or passphrase")
        }
        other => BackendError::internal(other.to_string()),
    }
}

impl Active {
    pub(super) async fn recover(&self, params: RecoverParams) -> Result<()> {
        self.client
            .encryption()
            .recovery()
            .recover(params.key.trim())
            .await
            .map_err(recovery_error)
    }

    pub(super) async fn enable_recovery(
        &self,
        params: EnableRecoveryParams,
    ) -> Result<RecoveryKey> {
        let recovery = self.client.encryption().recovery();
        let enable = recovery.enable();
        let recovery_key = match params.passphrase.as_deref() {
            Some(passphrase) => enable.with_passphrase(passphrase).await,
            None => enable.await,
        }
        .map_err(recovery_error)?;
        Ok(RecoveryKey { recovery_key })
    }
}
