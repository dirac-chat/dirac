//! Deleting an account on its homeserver (`account.deactivate`).

use super::{support::tokio, *};
use dirac_core::protocol::accounts::{DeactivateParams, Deactivated};
use dirac_core::protocol::devices::AccountManagementParams;

/// The test accounts of this file, which no other test uses: they are
/// closed for good.
const DEACTIVATED_ACCOUNTS: std::ops::Range<usize> = 74..76;

fn password(password: &str) -> Value {
    json!({ "stage": "m.login.password", "password": password })
}

/// Waits until the backend took an account its homeserver closed off the
/// list, which it does by itself.
async fn taken_off(ui: &mut Ui, accounts: u32, account: &str) {
    ui.wait(accounts, "the deleted account to be gone", |r| {
        (!r.keyed.contains_key(account)).then_some(())
    })
    .await;
}

/// A login as the account, straight to the homeserver: its status.
async fn login_status(homeserver: &str, account: &TestAccount) -> (u16, Value) {
    let answer = matrix_sdk::reqwest::Client::new()
        .post(format!("{homeserver}/_matrix/client/v3/login"))
        .header("Content-Type", "application/json")
        .body(
            json!({
                "type": "m.login.password",
                "identifier": { "type": "m.id.user", "user": account.user },
                "password": account.password,
            })
            .to_string(),
        )
        .send()
        .await
        .expect("an answer");
    let status = answer.status().as_u16();
    let body = answer.bytes().await.expect("a body");
    (status, serde_json::from_slice(&body).unwrap_or(Value::Null))
}

/// The account is closed on its homeserver only once the user said who they
/// are: giving up or a wrong password leaves it as it was. Closed, nobody
/// can sign in to it, it leaves its rooms, and the other account signed in
/// beside it goes on. The homeserver is asked to erase what it sent when
/// the user asks for it.
#[tokio::test(flavor = "multi_thread")]
async fn an_account_is_deleted_only_with_the_password_and_the_other_goes_on() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(
        accounts.len() >= DEACTIVATED_ACCOUNTS.end,
        "this test needs accounts of its own"
    );
    let (gone_account, other_account) = (
        &accounts[DEACTIVATED_ACCOUNTS.start],
        &accounts[DEACTIVATED_ACCOUNTS.start + 1],
    );
    let dir = data_dir("deactivate");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let gone = login_patiently(&mut ui, &homeserver, gone_account).await;
    let other = login_patiently(&mut ui, &homeserver, other_account).await;

    // A room the two share, with a message of the account to delete.
    let room_id = ui
        .request::<p::RoomCreate>(
            Some(&gone),
            CreateRoomParams {
                request: json!({ "name": "Farewell", "preset": "private_chat", "invite": [other] }),
            },
        )
        .await
        .room_id;
    let rooms = ui.subscribe::<p::Rooms>(Some(&other), Empty {}).await;
    ui.wait(rooms, "the invitation", |r| {
        r.keyed.get(&room_id).map(|_| ())
    })
    .await;
    ui.request::<p::RoomJoin>(
        Some(&other),
        JoinParams {
            id_or_alias: room_id.clone(),
            via: vec![],
        },
    )
    .await;

    // The homeserver is asked first, whatever account pages it names too
    // (Continuwuity names its own): every rig homeserver has the request.
    let pages = ui
        .request::<p::DevicesAccountManagement>(Some(&gone), AccountManagementParams::default())
        .await;
    eprintln!("account pages: {pages:?}");

    // Given up when asked: nothing changes.
    let mut asked = Vec::new();
    let given_up = ui
        .try_request_answering::<p::AccountDeactivate>(
            Some(&gone),
            DeactivateParams { erase: true },
            |_, ask| {
                asked.push(ask.clone());
                Value::Null
            },
        )
        .await
        .expect_err("given up");
    assert_eq!(given_up.code, ErrorCode::Cancelled, "{given_up:?}");
    assert_eq!(asked.len(), 1);
    assert!(
        asked[0]["flows"].as_array().unwrap().iter().any(|flow| flow
            .as_array()
            .unwrap()
            .contains(&json!("m.login.password"))),
        "{asked:?}"
    );
    let whoami = raw_get(
        &mut ui,
        &gone,
        "/_matrix/client/v3/account/whoami".to_owned(),
    )
    .await;
    assert_eq!(whoami["user_id"], gone, "{whoami}");

    // A wrong password is asked again with the homeserver's complaint; the
    // right one closes the account.
    let mut asked = Vec::new();
    let closed = ui
        .try_request_answering::<p::AccountDeactivate>(
            Some(&gone),
            DeactivateParams { erase: true },
            |_, ask| {
                asked.push(ask.clone());
                if asked.len() == 1 {
                    password("not the password")
                } else {
                    password(&gone_account.password)
                }
            },
        )
        .await
        .expect("closed");
    assert_eq!(
        closed,
        Deactivated::Closed {
            recorded: true,
            removed: true,
            error: None
        }
    );
    assert_eq!(asked.len(), 2, "{asked:?}");
    assert!(asked[0].get("error").is_none(), "{asked:?}");
    assert_eq!(asked[1]["error"]["errcode"], "M_FORBIDDEN", "{asked:?}");

    // Nobody signs in to it again. What the homeserver says then (the spec's
    // `M_USER_DEACTIVATED`, or another refusal) is what the UI shows when
    // the user logs in again to find out.
    let (status, refused) = login_status(&homeserver, gone_account).await;
    eprintln!("a login of the deleted account: {status} {refused}");
    assert!(status == 401 || status == 403, "{status} {refused}");

    // The other account goes on, and sees the deleted one leave the room.
    let deadline = std::time::Instant::now() + PATIENCE;
    loop {
        let members = raw_get(
            &mut ui,
            &other,
            format!(
                "/_matrix/client/v3/rooms/{}/joined_members",
                urlencode(&room_id)
            ),
        )
        .await;
        assert!(members["joined"].get(&other).is_some(), "{members}");
        if members["joined"].get(&gone).is_none() {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "the deleted account is still in the room: {members}"
        );
        tokio::time::sleep(std::time::Duration::from_secs(1)).await;
    }

    // The app stops before the UI removes the account: the next start
    // finishes the removal, says so once, and the other account goes on.
    drop(ui);
    backend.shutdown().await;
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let accounts_sub = ui.subscribe::<p::Accounts>(None, Empty {}).await;
    ui.wait(accounts_sub, "the deleted account to be gone", |r| {
        (!r.keyed.contains_key(&gone) && r.keyed.contains_key(&other)).then_some(())
    })
    .await;
    let state = ui.request::<p::AppGetState>(None, Empty {}).await;
    assert!(
        state
            .sessions_left
            .iter()
            .any(|left| left.deleted && left.user_id.as_deref() == Some(gone.as_str())),
        "{state:?}"
    );
    let whoami = raw_get(
        &mut ui,
        &other,
        "/_matrix/client/v3/account/whoami".to_owned(),
    )
    .await;
    assert_eq!(whoami["user_id"], other, "{whoami}");

    // The second account, without erasing, asked once.
    let closed = ui
        .try_request_answering::<p::AccountDeactivate>(
            Some(&other),
            DeactivateParams { erase: false },
            |_, _| password(&other_account.password),
        )
        .await
        .expect("closed");
    assert_eq!(
        closed,
        Deactivated::Closed {
            recorded: true,
            removed: true,
            error: None
        }
    );
    // The backend takes it off the list by itself.
    taken_off(&mut ui, accounts_sub, &other).await;
    let (status, refused) = login_status(&homeserver, other_account).await;
    assert!(status == 401 || status == 403, "{status} {refused}");

    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}
