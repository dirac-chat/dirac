//! A request to verify a new login reaches the verified device also when the
//! app was closed on it: while the request was sent, or before the user
//! answered it.

use super::tokio;
use super::*;

/// The device's app is opened on the data it was closed with.
async fn reopened(dir: &std::path::PathBuf, account: &str) -> (Backend, Ui, u32) {
    let backend = start(dir).await;
    let mut ui = Ui::connect(&backend);
    let accounts = ui.subscribe::<p::Accounts>(None, Empty {}).await;
    ui.wait(accounts, "the account to be back", |r| {
        (r.keyed.get(account)?["phase"] == "ready").then_some(())
    })
    .await;
    let flow = ui
        .subscribe::<p::VerificationStream>(Some(account), Empty {})
        .await;
    (backend, ui, flow)
}

#[tokio::test(flavor = "multi_thread")]
async fn a_request_sent_while_the_app_was_closed_is_asked_when_it_opens() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(
        accounts.len() >= VERIFIED_ACCOUNTS.end,
        "this test needs an account of its own"
    );
    let account = &accounts[VERIFIED_ACCOUNTS.start + 6];

    // The phone: verified, and its app closed.
    let phone_dir = data_dir("pending-phone");
    let phone_backend = start(&phone_dir).await;
    let mut phone = Ui::connect(&phone_backend);
    let user = login(&mut phone, &homeserver, account).await;
    let session = phone
        .subscribe::<p::SessionStream>(Some(&user), Empty {})
        .await;
    phone
        .wait(session, "the phone to be verified", |r| {
            (r.value["verified"] == true && r.value["roomListLoaded"] == true).then_some(())
        })
        .await;
    drop(phone);
    phone_backend.shutdown().await;
    drop(phone_backend);

    // A new login asks the account's other devices. The phone has never
    // heard of it.
    let new_dir = data_dir("pending-new");
    let new_backend = start(&new_dir).await;
    let mut new = Ui::connect(&new_backend);
    assert_eq!(login(&mut new, &homeserver, account).await, user);
    let new_session = new
        .subscribe::<p::SessionStream>(Some(&user), Empty {})
        .await;
    let new_id = new
        .wait(new_session, "the new login to be unverified", |r| {
            (r.value["verified"] == false)
                .then(|| r.value["deviceId"].as_str().map(str::to_owned))
                .flatten()
        })
        .await;
    let new_flow = new
        .subscribe::<p::VerificationStream>(Some(&user), Empty {})
        .await;
    new.request::<p::VerificationRequest>(Some(&user), RequestVerificationParams::default())
        .await;
    let flow_id = new
        .wait(new_flow, "the request to be out", |r| {
            (r.value["phase"] == "requested")
                .then(|| r.value["flowId"].as_str().map(str::to_owned))
                .flatten()
        })
        .await;
    let asked = |r: &support::Replica| {
        (r.value["flowId"] == flow_id.as_str()
            && r.value["phase"] == "requested"
            && r.value["incoming"] == true
            && r.value["otherDeviceId"] == new_id.as_str())
        .then_some(())
    };

    // The phone's app opens: it asks, without the new login asking again.
    let (phone_backend, mut phone, phone_flow) = reopened(&phone_dir, &user).await;
    phone
        .wait(phone_flow, "the request sent while it was closed", asked)
        .await;

    // Closed again without an answer, as when Android stops it. The
    // homeserver handed the request over once, and the next run asks all the
    // same.
    phone.pump(std::time::Duration::from_secs(2)).await;
    drop(phone);
    phone_backend.shutdown().await;
    drop(phone_backend);
    let (phone_backend, mut phone, phone_flow) = reopened(&phone_dir, &user).await;
    phone
        .wait(phone_flow, "the request left unanswered", asked)
        .await;

    // It goes through.
    let flow = || VerificationParams {
        flow_id: flow_id.clone(),
    };
    phone
        .request::<p::VerificationAccept>(
            Some(&user),
            AcceptVerificationParams {
                flow_id: flow_id.clone(),
                can_scan: false,
            },
        )
        .await;
    let emojis =
        |r: &support::Replica| (r.value["phase"] == "compare").then(|| r.value["emojis"].clone());
    let on_phone = phone.wait(phone_flow, "emoji on the phone", emojis).await;
    assert_eq!(
        new.wait(new_flow, "emoji on the new login", emojis).await,
        on_phone
    );
    phone
        .request::<p::VerificationConfirm>(Some(&user), flow())
        .await;
    new.request::<p::VerificationConfirm>(Some(&user), flow())
        .await;
    let done = |r: &support::Replica| (r.value["phase"] == "done").then_some(());
    phone.wait(phone_flow, "the phone to be done", done).await;
    new.wait(new_flow, "the new login to be done", done).await;
    new.wait(new_session, "the new login to be verified", |r| {
        (r.value["verified"] == true).then_some(())
    })
    .await;

    // Answered, it is not asked by the run after.
    phone.pump(std::time::Duration::from_secs(1)).await;
    drop(phone);
    phone_backend.shutdown().await;
    drop(phone_backend);
    let (phone_backend, mut phone, phone_flow) = reopened(&phone_dir, &user).await;
    phone.pump(std::time::Duration::from_secs(5)).await;
    assert!(
        phone.replica(phone_flow).value.is_null(),
        "{}",
        phone.replica(phone_flow).value
    );

    drop((phone, new));
    phone_backend.shutdown().await;
    new_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&phone_dir);
    let _ = std::fs::remove_dir_all(&new_dir);
}
