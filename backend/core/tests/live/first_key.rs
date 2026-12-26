//! Whether others can always reach a device that signed in a moment ago with
//! a room key: its fallback key is at the homeserver from the first upload on.
//! `DIRAC_TEST_SIGN_INS` (1) says how many devices sign in, each looked at by
//! itself.

use super::{
    Empty, OtherClient, Ui, Value, data_dir, device_id_of, json, json_of, live, login_patiently, p,
    start, tokio,
};

/// More than a device has one-time keys at the homeserver.
const MORE_THAN_ALL: usize = 60;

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
        ui.pump_for(std::time::Duration::from_secs(3)).await;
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
