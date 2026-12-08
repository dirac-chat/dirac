//! A sender for the Android push suite (`web/tests/android.push.mjs`): a
//! plain matrix-sdk client that encrypts as any other client does, so the
//! suite can send the phone messages it must decrypt with the app closed.
//!
//! It signs in with `DIRAC_SENDER_HOMESERVER`, `DIRAC_SENDER_USER` and
//! `DIRAC_SENDER_PASSWORD` as a new device, signs that device with a new
//! identity of the account (so that nothing warns about it), and then takes
//! one command per line on standard input:
//!
//! - `send <room ID> <text>`: syncs once, sends the text to the room
//!   (encrypted where the room is) and answers `sent <event ID>`;
//! - `quit`.
//!
//! Anything that fails answers `error <what>`. Only for test homeservers and
//! throwaway accounts.

use std::{env, time::Duration};

use matrix_sdk::{
    Client,
    config::SyncSettings,
    encryption::CrossSigningResetAuthType,
    ruma::{
        OwnedRoomId,
        api::client::uiaa::{AuthData, MatrixUserIdentifier, Password, UserIdentifier},
        events::room::message::RoomMessageEventContent,
    },
};

#[tokio::main]
async fn main() {
    // With `RUST_LOG`, what the SDK does goes to standard error.
    if env::var_os("RUST_LOG").is_some() {
        let _ = tracing_subscriber::fmt()
            .with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
            .with_writer(std::io::stderr)
            .try_init();
    }
    let var = |name: &str| env::var(name).unwrap_or_else(|_| panic!("{name} is not set"));
    let (homeserver, user, password) = (
        var("DIRAC_SENDER_HOMESERVER"),
        var("DIRAC_SENDER_USER"),
        var("DIRAC_SENDER_PASSWORD"),
    );
    let client = Client::builder()
        .homeserver_url(&homeserver)
        .respect_login_well_known(false)
        .build()
        .await
        .expect("a client");
    client
        .matrix_auth()
        .login_username(&user, &password)
        .initial_device_display_name("Push test sender")
        .send()
        .await
        .expect("the login");
    client
        .encryption()
        .wait_for_e2ee_initialization_tasks()
        .await;
    sync(&client).await.expect("a first sync");
    // A device its owner signed: the phone's timeline warns about none.
    if let Some(handle) = client
        .encryption()
        .reset_cross_signing()
        .await
        .expect("the identity is made")
        && let CrossSigningResetAuthType::Uiaa(info) = handle.auth_type()
    {
        let mut auth = Password::new(
            UserIdentifier::Matrix(MatrixUserIdentifier::new(
                client.user_id().expect("signed in").to_string(),
            )),
            password,
        );
        auth.session = info.session().map(ToOwned::to_owned);
        handle
            .auth(AuthData::Password(auth))
            .await
            .expect("the identity is signed");
    }
    sync(&client).await.expect("a sync");

    println!("ready");
    // Standard input is read on a thread of its own, one line at a time.
    let (lines, mut next) = tokio::sync::mpsc::unbounded_channel::<String>();
    std::thread::spawn(move || {
        for line in std::io::stdin().lines() {
            let Ok(line) = line else { break };
            if lines.send(line).is_err() {
                break;
            }
        }
    });
    while let Some(line) = next.recv().await {
        let answer = match line.split_once(' ') {
            Some(("send", rest)) => match rest.split_once(' ') {
                Some((room, text)) => send(&client, room, text)
                    .await
                    .map(|id| format!("sent {id}"))
                    .unwrap_or_else(|error| format!("error {error}")),
                None => "error send <room ID> <text>".to_owned(),
            },
            _ if line == "quit" => break,
            _ => format!("error unknown command: {line}"),
        };
        println!("{answer}");
    }
}

async fn sync(client: &Client) -> matrix_sdk::Result<()> {
    client
        .sync_once(SyncSettings::default().timeout(Duration::ZERO))
        .await
        .map(|_| ())
}

async fn send(client: &Client, room: &str, text: &str) -> Result<String, String> {
    // The rooms and members as they are now, and who has which devices.
    sync(client).await.map_err(|error| error.to_string())?;
    let room_id = OwnedRoomId::try_from(room).map_err(|error| error.to_string())?;
    let room = client
        .get_room(&room_id)
        .ok_or_else(|| "not in the room".to_owned())?;
    let sent = room
        .send(RoomMessageEventContent::text_plain(text))
        .await
        .map_err(|error| error.to_string())?;
    Ok(sent.response.event_id.to_string())
}
