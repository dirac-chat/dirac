//! Whether others can always reach a device that signed in a moment ago with
//! a room key: its fallback key is at the homeserver from the first upload on.
//! `DIRAC_TEST_SIGN_INS` (1) says how many devices sign in, each looked at by
//! itself.

use std::time::Duration;

use super::{
    Empty, OtherClient, Ui, Value, Verdict, data_dir, device_id_of, json, json_of, live,
    login_patiently, p, start, tokio,
};
use crate::support::Proxy;

/// More than a device has one-time keys at the homeserver.
const MORE_THAN_ALL: usize = 60;

/// Whose uploads are counted, and who takes the keys: accounts that no other
/// test writes to, which would take some too.
const USED_UP_ACCOUNTS: std::ops::Range<usize> = 105..107;

/// The key `other` gets for `device`, if any.
async fn claim(other: &OtherClient, user: &str, device: &str) -> Option<Value> {
    let body = json!({
        "one_time_keys": { user: { device: "signed_curve25519" } }, "timeout": 10_000,
    });
    let answer = other
        .http
        .post(format!("{}/_matrix/client/v3/keys/claim", other.homeserver))
        .bearer_auth(&other.token)
        .header("Content-Type", "application/json")
        .body(body.to_string())
        .send()
        .await
        .expect("a claim");
    let answer = json_of(answer).await;
    let keys = answer["one_time_keys"][user][device].as_object()?;
    keys.values().next().cloned()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_device_that_just_signed_in_is_never_without_a_key() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let times = std::env::var("DIRAC_TEST_SIGN_INS").map_or(1, |times| times.parse().unwrap());
    let other = OtherClient::login(&homeserver, &accounts[1]).await;
    let (mut at_once, mut empty, mut without) = (0, 0, 0);
    for n in 0..times {
        let dir = data_dir(&format!("first-key-{n}"));
        let backend = start(&dir).await;
        let mut ui = Ui::connect(&backend);
        let me = login_patiently(&mut ui, &homeserver, &accounts[0]).await;
        let device = device_id_of(&mut ui, &me).await;
        // Its first keys are there, and its first syncs answered.
        ui.pump_for(Duration::from_secs(3)).await;
        // It is away: nobody makes new keys for it.
        drop(ui);
        backend.shutdown().await;

        // Two that ask at the same moment both get one.
        for _ in 0..10 {
            let (one, two) = tokio::join!(claim(&other, &me, &device), claim(&other, &me, &device));
            at_once += 2;
            empty += usize::from(one.is_none()) + usize::from(two.is_none());
        }
        // And when there are no one-time keys left, the fallback key.
        let mut last = None;
        for _ in 0..MORE_THAN_ALL {
            last = claim(&other, &me, &device).await;
            if last.as_ref().is_none_or(|key| key["fallback"] == true) {
                break;
            }
        }
        without += usize::from(last.is_none());

        // Away for good.
        let backend = start(&dir).await;
        let mut ui = Ui::connect(&backend);
        _ = ui.try_request::<p::AuthLogout>(Some(&me), Empty {}).await;
        drop(ui);
        backend.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }
    eprintln!(
        "FIRST KEY: {without} of {times} devices without a fallback key, {empty} of {at_once} \
         claims at the same moment without a key"
    );
    assert_eq!((without, empty), (0, 0));
}

/// How often the device's app uploads keys in each of its starts: none while it
/// has some at the homeserver, and new ones when they are all used up.
#[tokio::test(flavor = "multi_thread")]
async fn a_device_whose_keys_are_used_up_makes_new_ones() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(
        accounts.len() >= USED_UP_ACCOUNTS.end,
        "this test needs accounts {USED_UP_ACCOUNTS:?}"
    );
    let accounts = &accounts[USED_UP_ACCOUNTS];
    let other = OtherClient::login(&homeserver, &accounts[1]).await;
    let proxy = Proxy::start(&homeserver, |_| Verdict::Forward).await;
    let dir = data_dir("used-up-keys");
    let (me, device) = {
        let backend = start(&dir).await;
        let mut ui = Ui::connect(&backend);
        let me = login_patiently(&mut ui, &proxy.url, &accounts[0]).await;
        let device = device_id_of(&mut ui, &me).await;
        ui.pump_for(Duration::from_secs(5)).await;
        drop(ui);
        backend.shutdown().await;
        (me, device)
    };
    let signing_in = proxy.count("/keys/upload");
    // The uploads of a start that lasts longer than a sync waits.
    let uploads_of_a_start = async || {
        let before = proxy.count("/keys/upload");
        let backend = start(&dir).await;
        let mut ui = Ui::connect(&backend);
        ui.pump_for(Duration::from_secs(40)).await;
        drop(ui);
        backend.shutdown().await;
        proxy.count("/keys/upload") - before
    };

    let with_all = uploads_of_a_start().await;
    let mut taken = 0;
    while claim(&other, &me, &device)
        .await
        .is_some_and(|key| key["fallback"] != true)
    {
        // Twice as many as usual where its first sync was answered before its
        // first keys were there, and it made as many again.
        taken += 1;
        assert!(taken < 2 * MORE_THAN_ALL, "still not used up");
    }
    let used_up = uploads_of_a_start().await;
    let key = claim(&other, &me, &device).await;
    let after_that = uploads_of_a_start().await;
    eprintln!(
        "USED UP: {taken} keys taken; uploads while signing in {signing_in}, in a start with all \
         keys {with_all}, with none {used_up}, after that {after_that}; then a key of its own {}",
        key.as_ref().is_some_and(|key| key["fallback"] != true)
    );
    assert!(
        key.is_some_and(|key| key["fallback"] != true),
        "no new keys"
    );
    // Where the count is left out, it is asked for first. The last start
    // replaces the key that was just taken.
    assert_eq!(with_all, 0);
    assert!(used_up <= 2 && after_that <= 1);

    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    _ = ui.try_request::<p::AuthLogout>(Some(&me), Empty {}).await;
    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}
