//! What is looked at before a key or passphrase the user types is put to use:
//! that making the key of it is work this device can do, and that the key is
//! the one the account's recovery is kept under.

use dirac_protocol::{BackendError, ErrorCode};
use matrix_sdk::{
    Client,
    encryption::secret_storage::{ImportError, SecretStorageError, SecretStore},
    ruma::{
        events::{
            EventContentFromType, GlobalAccountDataEventType, secret::request::SecretName,
            secret_storage::key::SecretStorageKeyEventContent,
        },
        serde::Raw,
    },
};
use matrix_sdk_base::crypto::{secret_storage::SecretStorageKey, vodozemac::base64_decode};
use serde_json::Value;

use crate::{
    error::{Context, Result},
    util::raw_value,
};

/// The most rounds a passphrase is taken through: twenty times what the
/// clients use (500,000), a few seconds. Far more only keeps the device busy
/// for minutes or hours.
pub(super) const ROUNDS_MOST: u64 = 10_000_000;

/// The rounds an exported key file asks for, where it is one.
pub(super) fn export_rounds(export: &str) -> Option<u64> {
    // Version, salt, initialization vector, rounds; in base64, 52 letters
    // hold them all.
    let payload: String = export
        .lines()
        .filter(|line| !line.starts_with("-----"))
        .collect();
    let head = base64_decode(payload.get(..52)?).ok()?;
    let rounds: [u8; 4] = head.get(33..37)?.try_into().ok()?;
    Some(u32::from_be_bytes(rounds).into())
}

/// The account's default recovery key as the homeserver describes it: its
/// event type and content.
async fn description(client: &Client) -> Result<Option<(GlobalAccountDataEventType, Value)>> {
    let storage = client.encryption().secret_storage();
    let default = storage
        .fetch_default_key_id()
        .await
        .context("reading the account's recovery key")?;
    let Some(default) = default.and_then(|raw| raw.deserialize().ok()) else {
        return Ok(None);
    };
    let kind = GlobalAccountDataEventType::SecretStorageKey(default.key_id);
    let content = client
        .account()
        .fetch_account_data(kind.clone())
        .await
        .context("reading the account's recovery key")?;
    Ok(content
        .and_then(|raw| raw_value(&raw))
        .map(|content| (kind, content)))
}

/// Whether making the recovery key of a passphrase is work this device can
/// do, by what the homeserver says of the key. What fails this read is told
/// at once: opening recovery would only ask the same again, as long.
pub(super) async fn recovery_in_reach(client: &Client) -> Result<bool> {
    Ok(description(client).await?.is_none_or(|(_, content)| {
        content["passphrase"]["iterations"]
            .as_u64()
            .is_none_or(|rounds| rounds <= ROUNDS_MOST)
    }))
}

/// What to tell of a key or passphrase that was `typed` and opened none of
/// what the account keeps with recovery. A recovery with a passphrase and no
/// check value takes a Recovery Key for a passphrase, so the right key fails
/// there as a wrong one does.
pub(super) async fn not_opened(client: &Client, typed: &str) -> BackendError {
    let described = description(client).await.ok().flatten();
    if let Some((kind, mut content)) = described
        && !has_check(&content)
        && let Some(object) = content.as_object_mut()
        && object.remove("passphrase").is_some()
        && opened_by(typed, &kind, &content)
    {
        return BackendError::new(
            ErrorCode::NotFound,
            "Your account's recovery was set up with a passphrase and does not open with a \
             Recovery Key here. Enter the passphrase instead.",
        );
    }
    BackendError::new(
        ErrorCode::BadRequest,
        "This Recovery Key or passphrase does not open your account's recovery. Check that it \
         is the newest one and try again, or make a new Recovery Key in Settings on a verified \
         device.",
    )
}

/// Whether the description of a key holds a value to check the key with.
fn has_check(content: &Value) -> bool {
    content["iv"].is_string() && content["mac"].is_string()
}

/// Whether only what a key opens tells if it is the account's.
pub(super) async fn is_unchecked(client: &Client) -> bool {
    matches!(description(client).await, Ok(Some((_, content))) if !has_check(&content))
}

/// Whether `key` is a recovery key, written out, that fits its description.
fn opened_by(key: &str, kind: &GlobalAccountDataEventType, content: &Value) -> bool {
    Raw::new(content)
        .ok()
        .and_then(|raw| {
            SecretStorageKeyEventContent::from_parts(&kind.to_string(), raw.json()).ok()
        })
        .is_some_and(|content| SecretStorageKey::from_account_data(key, content).is_ok())
}

/// Whether `store` was opened with the key the account's recovery is kept
/// under. A description may come without a check value, and any key then
/// opens the store: the key is the right one if what the homeserver has now
/// checks it, or if a secret kept under it opens. A secret that could not be
/// read says nothing of the key: that is an error, unless another opens.
pub(super) async fn is_recovery_key(client: &Client, store: &SecretStore) -> Result<bool> {
    if let Some((kind, mut content)) = description(client).await?
        && has_check(&content)
        && let Some(object) = content.as_object_mut()
    {
        // The key itself is checked, not a passphrase.
        object.remove("passphrase");
        if opened_by(&store.secret_storage_key(), &kind, &content) {
            return Ok(true);
        }
    }
    let mut unread = None;
    for secret in [
        SecretName::CrossSigningMasterKey,
        SecretName::CrossSigningSelfSigningKey,
        SecretName::CrossSigningUserSigningKey,
        SecretName::RecoveryKey,
    ] {
        match store.get_secret(secret).await {
            Ok(Some(_)) => return Ok(true),
            Ok(None)
            | Err(SecretStorageError::ImportError {
                error: ImportError::Decryption(_),
                ..
            }) => {}
            // The homeserver or the network: the next would fail as well.
            Err(SecretStorageError::ImportError {
                error: ImportError::Sdk(error),
                ..
            }) => {
                return Err(error).context("reading what your account keeps with recovery");
            }
            Err(error) => {
                unread = Some(BackendError::internal(format!(
                    "reading what your account keeps with recovery: {error}"
                )));
            }
        }
    }
    unread.map_or(Ok(false), Err)
}

#[cfg(test)]
mod tests {
    use matrix_sdk::test_utils::{
        mocks::MatrixMockServer,
        wiremock::{
            Mock, ResponseTemplate,
            matchers::{method, path_regex},
        },
    };
    use serde_json::json;

    use super::*;

    /// What a homeserver says of account data the account has not.
    fn not_there() -> (u16, Value) {
        (404, json!({ "errcode": "M_NOT_FOUND", "error": "no" }))
    }

    /// A client of an account whose homeserver has this account data.
    async fn account(data: Vec<(String, Value)>) -> (MatrixMockServer, Client) {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let (status, body) = not_there();
        Mock::given(method("GET"))
            .and(path_regex("/account_data/"))
            .respond_with(ResponseTemplate::new(status).set_body_json(body))
            .with_priority(10)
            .mount(server.server())
            .await;
        for (kind, content) in data {
            let kind = kind.replace('.', "\\.");
            Mock::given(method("GET"))
                .and(path_regex(format!("/account_data/{kind}$")))
                .respond_with(ResponseTemplate::new(200).set_body_json(content))
                .mount(server.server())
                .await;
        }
        (server, client)
    }

    /// The answer of a homeserver that has this account data to a read of it.
    fn given(
        data: &[(String, Value)],
        received: &crate::account::fake::Received,
    ) -> Option<(u16, Value)> {
        if received.method != "GET" || !received.path.contains("/account_data/") {
            return None;
        }
        let found = data
            .iter()
            .find(|(kind, _)| received.path.ends_with(&format!("/account_data/{kind}")));
        Some(found.map_or_else(not_there, |(_, content)| (200, content.clone())))
    }

    /// Account data that describes `key` as the default one, changed by
    /// `change`, and a secret kept under `secret_key`.
    fn data(
        key: &SecretStorageKey,
        change: impl FnOnce(&mut Value),
        secret_key: Option<&SecretStorageKey>,
    ) -> Vec<(String, Value)> {
        let mut content = serde_json::to_value(key.event_content()).unwrap();
        change(&mut content);
        let mut data = vec![
            (
                "m.secret_storage.default_key".to_owned(),
                json!({ "key": key.key_id() }),
            ),
            (key.event_type().to_string(), content),
        ];
        if let Some(secret_key) = secret_key {
            let name = SecretName::CrossSigningSelfSigningKey;
            let sealed = secret_key.encrypt(b"a secret".to_vec(), &name);
            data.push((
                name.to_string(),
                json!({ "encrypted": { key.key_id(): sealed } }),
            ));
        }
        data
    }

    fn without_check(content: &mut Value) {
        let content = content.as_object_mut().unwrap();
        content.remove("iv");
        content.remove("mac");
    }

    /// Whether the key typed opens the store, and is the account's.
    async fn tried(data: Vec<(String, Value)>, typed: &str) -> Option<bool> {
        let (_server, client) = account(data).await;
        let storage = client.encryption().secret_storage();
        let store = storage.open_secret_store(typed).await.ok()?;
        Some(is_recovery_key(&client, &store).await.unwrap())
    }

    #[tokio::test]
    async fn a_recovery_key_is_checked_before_it_is_used() {
        let (key, other) = (SecretStorageKey::new(), SecretStorageKey::new());
        let (right, wrong) = (key.to_base58(), other.to_base58());
        // By the check value of its description.
        assert_eq!(tried(data(&key, |_| (), None), &right).await, Some(true));
        assert_eq!(tried(data(&key, |_| (), None), &wrong).await, None);
        // Without one, by a secret kept under it.
        let kept = || data(&key, without_check, Some(&key));
        assert_eq!(tried(kept(), &right).await, Some(true));
        assert_eq!(tried(kept(), &wrong).await, Some(false));
        // With neither, nothing tells.
        let bare = || data(&key, without_check, None);
        assert_eq!(tried(bare(), &right).await, Some(false));
        let elsewhere = || data(&key, without_check, Some(&other));
        assert_eq!(tried(elsewhere(), &right).await, Some(false));
    }

    #[tokio::test]
    async fn a_passphrase_is_checked_before_it_is_used() {
        let key = SecretStorageKey::new_from_passphrase("green tea");
        let one_round = |content: &mut Value| {
            without_check(content);
            content["passphrase"]["iterations"] = json!(1);
        };
        // Not the key the secrets are kept under.
        let changed = data(&key, one_round, Some(&key));
        assert_eq!(tried(changed, "green tea").await, Some(false));
    }

    #[tokio::test]
    async fn a_passphrase_is_taken_through_so_many_rounds_at_most() {
        let key = SecretStorageKey::new_from_passphrase("green tea");
        for (rounds, in_reach) in [
            (500_000, true),
            (ROUNDS_MOST, true),
            (ROUNDS_MOST + 1, false),
        ] {
            let change = |content: &mut Value| content["passphrase"]["iterations"] = json!(rounds);
            let (_server, client) = account(data(&key, change, None)).await;
            assert_eq!(
                recovery_in_reach(&client).await.unwrap(),
                in_reach,
                "{rounds}"
            );
        }
        let (_server, client) = account(Vec::new()).await;
        assert!(
            recovery_in_reach(&client).await.unwrap(),
            "opening it says why"
        );
    }

    /// A homeserver that fails the first read is not asked the same again:
    /// each time may take as long as all its tries do.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_failed_read_of_recovery_is_told_at_once() {
        use dirac_protocol::crypto::RecoverParams;

        let (account, active, dir, _) = super::super::auth::tests::signed_in(|received| {
            received
                .path
                .contains("/account_data/m.secret_storage.")
                .then(|| (403, json!({ "errcode": "M_FORBIDDEN", "error": "not now" })))
        })
        .await;
        let typed = || RecoverParams {
            key: "green tea".to_owned(),
        };
        for recovers in [true, false] {
            let error = match recovers {
                true => active.recover(typed()).await,
                false => active.set_up_backup(typed()).await,
            };
            // The first read's own failure: nothing was asked after it.
            let error = error.unwrap_err();
            assert!(
                (error.message).starts_with("reading the account's recovery key"),
                "{error:?}"
            );
            assert_eq!(error.matrix.unwrap().status, 403);
        }
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// What the homeserver did not give says nothing of the key.
    #[tokio::test]
    async fn a_secret_that_could_not_be_read_is_not_a_wrong_key() {
        let key = SecretStorageKey::new();
        let master = "/account_data/m\\.cross_signing\\.master$";
        let fails = |status: u16| {
            Mock::given(method("GET"))
                .and(path_regex(master))
                .respond_with(ResponseTemplate::new(status).set_body_json(json!({
                    "errcode": "M_FORBIDDEN", "error": "not now",
                })))
        };
        let (server, client) = account(data(&key, without_check, None)).await;
        fails(403).mount(server.server()).await;
        let storage = client.encryption().secret_storage();
        let store = storage.open_secret_store(&key.to_base58()).await.unwrap();
        let error = is_recovery_key(&client, &store).await.unwrap_err();
        assert_eq!(error.matrix.unwrap().status, 403);

        // One that is no secret at all does not hide another that opens.
        let mut kept = data(&key, without_check, Some(&key));
        let broken = (
            "m.cross_signing.master".to_owned(),
            json!({ "encrypted": 1 }),
        );
        kept.push(broken.clone());
        assert_eq!(tried(kept, &key.to_base58()).await, Some(true));
        let mut kept = data(&key, without_check, None);
        kept.push(broken);
        let (_server, client) = account(kept).await;
        let storage = client.encryption().secret_storage();
        let store = storage.open_secret_store(&key.to_base58()).await.unwrap();
        assert!(is_recovery_key(&client, &store).await.is_err());
    }

    /// A recovery with a passphrase and no check value takes a Recovery Key
    /// for a passphrase: it asks for the passphrase then, and tells any
    /// other key as one that does not open it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_recovery_that_takes_only_its_passphrase_asks_for_it() {
        use dirac_protocol::crypto::RecoverParams;

        let key = SecretStorageKey::new_from_passphrase("green tea");
        let change = |content: &mut Value| {
            without_check(content);
            content["passphrase"]["iterations"] = json!(1);
        };
        let kept = data(&key, change, Some(&key));
        let (account, active, dir, _) =
            super::super::auth::tests::signed_in(move |received| given(&kept, received)).await;
        for (typed, code, says) in [
            (
                key.to_base58(),
                ErrorCode::NotFound,
                "the passphrase instead",
            ),
            ("black tea".to_owned(), ErrorCode::BadRequest, "try again"),
        ] {
            let params = || RecoverParams { key: typed.clone() };
            for error in [
                active.recover(params()).await.unwrap_err(),
                active.set_up_backup(params()).await.unwrap_err(),
            ] {
                assert_eq!(error.code, code, "{error:?}");
                assert!(error.message.contains(says), "{error:?}");
            }
        }
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Setting up a backup and recovering look before they do anything.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_key_is_looked_at_before_any_work_is_done() {
        use std::sync::{Arc, Mutex};

        use dirac_protocol::crypto::RecoverParams;

        let key = SecretStorageKey::new_from_passphrase("green tea");
        let kept = Arc::new(Mutex::new(data(&key, without_check, Some(&key))));
        let (account, active, dir, log) = super::super::auth::tests::signed_in({
            let kept = kept.clone();
            move |received| given(&kept.lock().unwrap(), received)
        })
        .await;
        let typed = |key: &str| RecoverParams {
            key: key.to_owned(),
        };

        // A key that is not the account's: no backup is made.
        let other = SecretStorageKey::new().to_base58();
        let error = active.set_up_backup(typed(&other)).await.unwrap_err();
        assert!(error.message.contains("does not open"), "{error:?}");
        let made = |line: &String| line.starts_with("POST") && line.contains("room_keys/version");
        assert!(!log.lock().unwrap().iter().any(made));

        // A passphrase that would take too long.
        let rounds = ROUNDS_MOST + 1;
        let long = |content: &mut Value| content["passphrase"]["iterations"] = json!(rounds);
        *kept.lock().unwrap() = data(&key, long, None);
        for error in [
            active.set_up_backup(typed("green tea")).await.unwrap_err(),
            active.recover(typed("green tea")).await.unwrap_err(),
        ] {
            assert!(error.message.contains("cannot open"), "{error:?}");
        }
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_key_file_is_looked_at_before_it_is_opened() {
        use std::sync::Arc;

        use dirac_protocol::{crypto::ImportKeysParams, media::FileRef};
        use matrix_sdk_base::crypto::vodozemac::base64_encode;

        let (account, active, dir, _) = super::super::auth::tests::signed_in(|_| None).await;
        // Version, salt, initialization vector, rounds, then what is sealed.
        let mut file = vec![1];
        file.extend([0; 32]);
        file.extend(u32::try_from(ROUNDS_MOST + 1).unwrap().to_be_bytes());
        file.extend([0; 64]);
        let file = format!(
            "-----BEGIN MEGOLM SESSION DATA-----\n{}\n-----END MEGOLM SESSION DATA-----\n",
            base64_encode(file)
        );
        let host: Arc<dyn crate::host::Host> =
            Arc::new(crate::host::native::DirHost::new(&dir, "Dirac test"));
        let params = ImportKeysParams {
            passphrase: "green tea".to_owned(),
            file: FileRef { id: String::new() },
        };
        let error = active.import_keys(params, file.into_bytes(), &host).await;
        let error = error.err().unwrap();
        assert!(error.message.contains("reasonable time"), "{error:?}");
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_rounds_of_a_key_file_are_read() {
        for rounds in [1, 1000] {
            let export =
                matrix_sdk_base::crypto::encrypt_room_key_export(&[], "green tea", rounds).unwrap();
            assert_eq!(export_rounds(&export), Some(rounds.into()));
        }
        assert_eq!(export_rounds("not a key file"), None);
        assert_eq!(export_rounds(""), None);
    }
}
