//! The key of a message written right before its device logs out
//! (`crypto.backUpKeys`).

use super::{support::tokio, *};

/// The test account of this file, which no other test uses.
const LAST_KEYS_ACCOUNT: usize = 93;

/// The first message of a new encrypted room, with a key made for it, is
/// written, and its device logs out at once: `crypto.backUpKeys` has the key
/// in the backup by then, and a new device reads the message.
#[tokio::test(flavor = "multi_thread")]
async fn a_message_written_right_before_a_logout_is_read_on_a_new_device() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let Some(account) = accounts.get(LAST_KEYS_ACCOUNT) else {
        eprintln!("skipped: this test needs an account of its own");
        return;
    };

    let first_dir = data_dir("last-keys-first");
    let first_backend = start(&first_dir).await;
    let mut first = Ui::connect(&first_backend);
    let me = login(&mut first, &homeserver, account).await;
    let recovery_key = hold_recovery(&mut first, &me, &account.password).await;
    let room_id = write_note(&mut first, &me, "one last thing").await;
    let left = first
        .request::<p::CryptoBackUpKeys>(Some(&me), Empty {})
        .await;
    assert_eq!(left.waiting, 0, "every key is in the backup");
    first.request::<p::AuthLogout>(Some(&me), Empty {}).await;
    drop(first);
    first_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&first_dir);

    let second_dir = data_dir("last-keys-second");
    let second_backend = start(&second_dir).await;
    let mut second = Ui::connect(&second_backend);
    login(&mut second, &homeserver, account).await;
    second
        .request::<p::CryptoRecover>(Some(&me), RecoverParams { key: recovery_key })
        .await;
    read_note(&mut second, &me, &room_id, "one last thing").await;
    drop(second);
    second_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&second_dir);
}
