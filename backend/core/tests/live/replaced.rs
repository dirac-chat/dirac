//! Messages to somebody the user verified by hand, once their identity was
//! replaced: held until the user gives the verification up, or verifies them
//! again.

use super::tokio;
use super::*;

const REPLACED_ACCOUNTS: std::ops::Range<usize> = 87..89;

/// One asks the other to verify each other, and both say that the emoji
/// match. Returns the room it took place in.
async fn verify(
    ui: &mut Ui,
    [alice, bob]: [&str; 2],
    [alice_flow, bob_flow]: [u32; 2],
    joined: bool,
) -> String {
    let before = ui.replica(alice_flow).value["flowId"].clone();
    ui.request::<p::VerificationRequestUser>(
        Some(alice),
        RequestUserVerificationParams {
            user_id: bob.to_owned(),
            can_scan: false,
            replaces: None,
        },
    )
    .await;
    let (flow_id, room_id) = ui
        .wait(alice_flow, "the request to be out", |r| {
            (r.value["phase"] == "requested" && r.value["flowId"] != before)
                .then(|| {
                    Some((
                        r.value["flowId"].as_str()?.to_owned(),
                        r.value["roomId"].as_str()?.to_owned(),
                    ))
                })
                .flatten()
        })
        .await;
    if !joined {
        let id_or_alias = room_id.clone();
        ui.request::<p::RoomJoin>(
            Some(bob),
            JoinParams {
                id_or_alias,
                via: vec![],
            },
        )
        .await;
    }
    ui.wait(bob_flow, "the request to reach Bob", |r| {
        (r.value["flowId"] == flow_id.as_str() && r.value["phase"] == "requested").then_some(())
    })
    .await;
    ui.request::<p::VerificationAccept>(
        Some(bob),
        AcceptVerificationParams {
            flow_id: flow_id.clone(),
            can_scan: false,
        },
    )
    .await;
    let flow = VerificationParams { flow_id };
    let in_phase =
        |phase: &'static str| move |r: &support::Replica| (r.value["phase"] == phase).then_some(());
    for stream in [alice_flow, bob_flow] {
        ui.wait(stream, "the emoji", in_phase("compare")).await;
    }
    for user in [alice, bob] {
        ui.request::<p::VerificationConfirm>(Some(user), flow.clone())
            .await;
    }
    for stream in [alice_flow, bob_flow] {
        ui.wait(stream, "the verification to be done", in_phase("done"))
            .await;
    }
    room_id
}

/// Queues a text of the account's in the room.
async fn say(ui: &mut Ui, account: &str, room_id: &str, body: &str) {
    ui.request::<p::TimelineSend>(
        Some(account),
        SendParams {
            room_id: room_id.to_owned(),
            focus: Focus::Live,
            show_hidden: false,
            content: json!({ "msgtype": "m.text", "body": body }),
            event_type: None,
            reply_to: None,
            txn_id: None,
        },
    )
    .await;
}

/// Where the sending of a text stands, or `null` once it is sent.
fn state_of(r: &support::Replica, text: &str) -> Option<Value> {
    let found = messages(&r.list)
        .into_iter()
        .find(|(_, body)| *body == text);
    let (item, _) = found?;
    Some(match item["sendState"]["t"].as_str() {
        None | Some("sent") => Value::Null,
        _ => item["sendState"].clone(),
    })
}

#[tokio::test(flavor = "multi_thread")]
async fn a_message_is_held_for_somebody_whose_verified_identity_was_replaced() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(
        accounts.len() >= REPLACED_ACCOUNTS.end,
        "this test needs accounts of its own"
    );
    let [alice_login, bob_login] = [0, 1].map(|n| &accounts[REPLACED_ACCOUNTS.start + n]);
    let dir = data_dir("replaced");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let alice = login(&mut ui, &homeserver, alice_login).await;
    let bob = login(&mut ui, &homeserver, bob_login).await;
    hold_the_identity(&mut ui, &alice, &alice_login.password).await;
    hold_the_identity(&mut ui, &bob, &bob_login.password).await;
    let mut flows = [0; 2];
    for (flow, user) in flows.iter_mut().zip([&alice, &bob]) {
        *flow = ui
            .subscribe::<p::VerificationStream>(Some(user), Empty {})
            .await;
    }
    let both = [alice.as_str(), bob.as_str()];

    let room_id = verify(&mut ui, both, flows, false).await;
    let replaced = ui
        .subscribe::<p::ReplacedPeopleStream>(
            Some(&alice),
            RoomParams {
                room_id: room_id.clone(),
            },
        )
        .await;
    let is = |wanted: Value| move |r: &support::Replica| (r.value == wanted).then_some(());
    ui.wait(replaced, "nobody to be replaced", is(json!([])))
        .await;
    let timeline = ui
        .subscribe::<p::Timeline>(Some(&alice), live_timeline(&room_id))
        .await;
    let bobs = ui
        .subscribe::<p::Timeline>(Some(&bob), live_timeline(&room_id))
        .await;
    let sent = |text: &'static str| {
        move |r: &support::Replica| state_of(r, text).filter(Value::is_null).map(drop)
    };
    say(&mut ui, &alice, &room_id, "to the one I verified").await;
    ui.wait(timeline, "it to go", sent("to the one I verified"))
        .await;

    // A device of theirs that nobody verified holds nothing.
    let spare = sdk_client(&homeserver, bob_login).await;
    say(&mut ui, &alice, &room_id, "to a new device too").await;
    ui.wait(timeline, "it to go", sent("to a new device too"))
        .await;
    assert_eq!(ui.replica(replaced).value, json!([]));

    // Bob sets up everything anew: Alice learns it with the next sync.
    let reset = async |ui: &mut Ui| {
        let key = answer_passwords::<p::CryptoResetIdentity>(
            ui,
            &bob,
            ResetIdentityParams {
                passphrase: None,
                ..Default::default()
            },
            &[&bob_login.password],
        )
        .await
        .expect("the reset with the password")
        .0;
        keep_key(ui, &bob, &key).await;
        ui.wait(replaced, "Bob to be replaced", is(json!([bob])))
            .await;
    };
    let held = |text: &'static str, bob: &str| {
        let wanted = json!({ "t": "identityReplaced", "userIds": [bob] });
        move |r: &support::Replica| {
            state_of(r, text)
                .is_some_and(|state| state["t"] == "failed" && state["reason"] == wanted)
                .then_some(())
        }
    };
    reset(&mut ui).await;
    say(&mut ui, &alice, &room_id, "the first held").await;
    ui.wait(timeline, "it to be held", held("the first held", &bob))
        .await;
    say(&mut ui, &alice, &room_id, "the second held").await;
    ui.pump_for(std::time::Duration::from_secs(3)).await;
    assert!(
        state_of(ui.replica(timeline), "the second held").is_some_and(|state| !state.is_null()),
        "it waits behind the first"
    );
    for text in ["the first held", "the second held"] {
        assert_eq!(state_of(ui.replica(bobs), text), None, "{text} went out");
    }
    // Nothing is held where nothing is encrypted.
    let open = ui
        .request::<p::RoomCreate>(
            Some(&alice),
            CreateRoomParams {
                request: json!({ "name": "In the open", "invite": [bob] }),
            },
        )
        .await
        .room_id;
    super::joined_in_list(&mut ui, &alice, &open).await;
    let in_the_open = ui
        .subscribe::<p::Timeline>(Some(&alice), live_timeline(&open))
        .await;
    say(&mut ui, &alice, &open, "for everybody").await;
    ui.wait(in_the_open, "it to go", sent("for everybody"))
        .await;

    // Alice sends them all the same: both go, in their order, and what comes
    // after them.
    ui.request::<p::UserGiveUpVerification>(
        Some(&alice),
        UsersParams {
            user_ids: vec![bob.clone()],
        },
    )
    .await;
    for text in ["the first held", "the second held"] {
        ui.wait(timeline, text, sent(text)).await;
        ui.wait(bobs, text, sent(text)).await;
    }
    ui.wait(replaced, "nobody to be replaced", is(json!([])))
        .await;
    // They are as if never verified: another new identity holds nothing.
    let key = answer_passwords::<p::CryptoResetIdentity>(
        &mut ui,
        &bob,
        ResetIdentityParams {
            passphrase: None,
            ..Default::default()
        },
        &[&bob_login.password],
    )
    .await
    .expect("the reset with the password")
    .0;
    keep_key(&mut ui, &bob, &key).await;
    say(&mut ui, &alice, &room_id, "to anybody").await;
    ui.wait(timeline, "it to go", sent("to anybody")).await;
    assert_eq!(ui.replica(replaced).value, json!([]));

    // Verified once more, and replaced: this time she verifies them again.
    // The request goes through the very chat that is held.
    assert_eq!(verify(&mut ui, both, flows, true).await, room_id);
    reset(&mut ui).await;
    say(&mut ui, &alice, &room_id, "the third held").await;
    ui.wait(timeline, "it to be held", held("the third held", &bob))
        .await;
    assert_eq!(verify(&mut ui, both, flows, true).await, room_id);
    ui.wait(timeline, "it to go by itself", sent("the third held"))
        .await;
    ui.wait(bobs, "it to reach Bob", sent("the third held"))
        .await;
    ui.wait(replaced, "nobody to be replaced", is(json!([])))
        .await;

    drop(spare);
    drop(ui);
    drop(backend);
    let _ = std::fs::remove_dir_all(&dir);
}
