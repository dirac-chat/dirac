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

const MEMBERSHIP: &str = "org.matrix.msc3401.call.member";
const CALL_KEY: &str = "io.element.call.encryption_keys";
const WIDGET: &str = "replaced-call";

/// A device in the call of a room, with its widget's messages.
struct InCall {
    account: String,
    device_id: String,
    room_id: String,
    stream: u32,
    call_id: String,
}

impl InCall {
    async fn join(ui: &mut Ui, account: &str, room_id: &str) -> Self {
        let whoami = raw_get(ui, account, "/_matrix/client/v3/account/whoami".to_owned()).await;
        let device_id = whoami["device_id"].as_str().unwrap().to_owned();
        let key = format!("_{account}_{device_id}_m.call");
        let own = json!({
            "application": "m.call", "call_id": "", "scope": "m.room",
            "device_id": device_id, "membershipID": format!("{account}:{device_id}"),
            "expires": 14_400_000,
            "focus_active": { "type": "livekit", "focus_selection": "multi_sfu" },
            "foci_preferred": [],
        });
        ui.request::<p::RawRequest>(
            Some(account),
            RawRequestParams {
                method: "PUT".to_owned(),
                path: format!(
                    "/_matrix/client/v3/rooms/{room_id}/state/{MEMBERSHIP}/{}",
                    urlencode(&key)
                ),
                query: None,
                body: Some(own),
            },
        )
        .await;
        let stream = ui
            .subscribe::<p::Call>(
                Some(account),
                p::calls::CallParams {
                    room_id: room_id.to_owned(),
                    widget_id: WIDGET.to_owned(),
                    url: "https://call.example.org/".to_owned(),
                    answering: None,
                    launch: None,
                },
            )
            .await;
        let call_id = ui.replica(stream).values[0]["callId"]
            .as_str()
            .unwrap()
            .to_owned();
        let call = Self {
            account: account.to_owned(),
            device_id,
            room_id: room_id.to_owned(),
            stream,
            call_id,
        };
        call.ask(ui, "loaded", "content_loaded", json!({})).await;
        for (action, response) in [
            (
                "capabilities",
                json!({ "capabilities": [
                    format!("org.matrix.msc3819.send.to_device:{CALL_KEY}"),
                    format!("org.matrix.msc3819.receive.to_device:{CALL_KEY}"),
                    format!("org.matrix.msc2762.receive.state_event:{MEMBERSHIP}"),
                    "org.matrix.msc2762.receive.state_event:m.room.member",
                ] }),
            ),
            ("notify_capabilities", json!({})),
        ] {
            let mut reply = ui
                .wait(stream, action, |r| {
                    to_widget(r)
                        .into_iter()
                        .find(|m| m["api"] == "toWidget" && m["action"] == action)
                })
                .await;
            reply["response"] = response;
            call.say(ui, reply.to_string()).await;
        }
        call
    }

    async fn say(&self, ui: &mut Ui, message: String) {
        ui.request::<p::CallFromWidget>(
            Some(&self.account),
            p::calls::FromWidgetParams {
                call_id: self.call_id.clone(),
                message,
            },
        )
        .await;
    }

    async fn ask(&self, ui: &mut Ui, id: &str, action: &str, data: Value) {
        let message = json!({
            "api": "fromWidget", "widgetId": WIDGET, "requestId": id,
            "action": action, "data": data,
        });
        self.say(ui, message.to_string()).await;
    }

    /// Sends the media key `index` to another device in the call, and says
    /// whether it was left out.
    async fn leaves_out(&self, ui: &mut Ui, other: &InCall, index: u64) -> bool {
        let content = json!({
            "room_id": self.room_id,
            "member": { "claimed_device_id": self.device_id },
            "keys": { "index": index, "key": "k" },
        });
        let id = format!("key-{index}");
        let messages = json!({ &other.account: { &other.device_id: content } });
        self.ask(
            ui,
            &id,
            "send_to_device",
            json!({ "type": CALL_KEY, "encrypted": true, "messages": messages }),
        )
        .await;
        let answer = answer_to(ui, self.stream, &id).await;
        assert!(answer.get("error").is_none(), "{answer}");
        answer["omitted"][&other.account] == json!([other.device_id])
    }

    fn has_key(r: &support::Replica, index: u64) -> bool {
        to_widget(r).iter().any(|m| {
            m["action"] == "send_to_device" && m["data"]["content"]["keys"]["index"] == index
        })
    }
}

/// An encrypted room of Alice's with one message from before anybody else came.
async fn room_with_a_past(ui: &mut Ui, alice: &str) -> String {
    let room_id = ui
        .request::<p::RoomCreate>(
            Some(alice),
            CreateRoomParams {
                request: json!({
                    "name": "With a past",
                    "initial_state": [{
                        "type": "m.room.encryption", "state_key": "",
                        "content": { "algorithm": "m.megolm.v1.aes-sha2" },
                    }],
                }),
            },
        )
        .await
        .room_id;
    super::joined_in_list(ui, alice, &room_id).await;
    let timeline = ui
        .subscribe::<p::Timeline>(Some(alice), live_timeline(&room_id))
        .await;
    say(ui, alice, &room_id, "from before Bob").await;
    ui.wait(timeline, "it to go", |r| {
        state_of(r, "from before Bob")
            .filter(Value::is_null)
            .map(drop)
    })
    .await;
    ui.unsubscribe(timeline);
    room_id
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
    // In a call when it happens: the call goes on, and only Bob gets no key
    // any more.
    let alices_call = InCall::join(&mut ui, &alice, &room_id).await;
    let bobs_call = InCall::join(&mut ui, &bob, &room_id).await;
    let _ = alices_call.leaves_out(&mut ui, &bobs_call, 1).await;
    ui.wait(bobs_call.stream, "a key from before", |r| {
        InCall::has_key(r, 1).then_some(())
    })
    .await;
    reset(&mut ui).await;
    assert!(
        alices_call.leaves_out(&mut ui, &bobs_call, 2).await,
        "a key went to Bob"
    );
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

    // An edit of what went before waits with them.
    let (item_id, event_id) = {
        let list = messages(&ui.replica(timeline).list);
        let (item, _) = list
            .iter()
            .find(|(_, body)| *body == "to a new device too")
            .unwrap();
        let text = |field: &str| item[field].as_str().unwrap().to_owned();
        (text("id"), text("eventId"))
    };
    let edited = ui
        .request::<p::TimelineEdit>(
            Some(&alice),
            EditParams {
                room_id: room_id.clone(),
                focus: Focus::Live,
                show_hidden: false,
                item_id,
                content: json!({ "msgtype": "m.text", "body": "edited meanwhile" }),
                mentions: None,
                edit_id: None,
            },
        )
        .await;
    assert_eq!(edited.event_id, None, "the edit went out");

    // Nor is a history that has no keys: an invitation there says nothing of
    // Bob's identity.
    let plain = ui
        .request::<p::RoomCreate>(
            Some(&alice),
            CreateRoomParams {
                request: json!({ "name": "In the open too" }),
            },
        )
        .await
        .room_id;
    super::joined_in_list(&mut ui, &alice, &plain).await;
    let invited = ui
        .request::<p::RoomInvite>(
            Some(&alice),
            MemberActionParams {
                room_id: plain,
                user_id: bob.clone(),
                reason: None,
            },
        )
        .await;
    assert!(
        !matches!(
            invited.history,
            Some(p::rooms::HistoryShare::IdentityReplaced)
        ),
        "{invited:?}"
    );

    // An invitation goes, the keys of the room's past do not.
    let past = room_with_a_past(&mut ui, &alice).await;
    let held_history = ui
        .subscribe::<p::HeldHistoryStream>(
            Some(&alice),
            RoomParams {
                room_id: past.clone(),
            },
        )
        .await;
    let invited = ui
        .request::<p::RoomInvite>(
            Some(&alice),
            MemberActionParams {
                room_id: past.clone(),
                user_id: bob.clone(),
                reason: None,
            },
        )
        .await;
    assert!(
        matches!(
            invited.history,
            Some(p::rooms::HistoryShare::IdentityReplaced)
        ),
        "{invited:?}"
    );
    let waits = json!([{ "userId": bob, "share": { "t": "identityReplaced" } }]);
    ui.wait(held_history, "the past to wait for Bob", is(waits))
        .await;
    let member = MemberParams {
        room_id: past.clone(),
        user_id: bob.clone(),
    };
    let again = ui
        .request::<p::RoomShareHistory>(Some(&alice), member.clone())
        .await;
    assert!(
        matches!(again, p::rooms::HistoryShare::IdentityReplaced),
        "{again:?}"
    );
    assert!(
        !InCall::has_key(ui.replica(bobs_call.stream), 2),
        "a call key went to Bob"
    );
    assert!(
        ui.replica(alices_call.stream).ended.is_none(),
        "the call goes on"
    );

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
    ui.wait(bobs, "the edit", sent("edited meanwhile")).await;
    ui.wait(replaced, "nobody to be replaced", is(json!([])))
        .await;
    // So do the key of the call and those of the room's past, by themselves.
    ui.wait(bobs_call.stream, "the call key that waited", |r| {
        InCall::has_key(r, 2).then_some(())
    })
    .await;
    ui.unsubscribe(alices_call.stream);
    ui.unsubscribe(bobs_call.stream);
    ui.wait(held_history, "the past to wait for nobody", is(json!([])))
        .await;
    let went = ui
        .request::<p::RoomShareHistory>(Some(&alice), member)
        .await;
    assert!(
        matches!(went, p::rooms::HistoryShare::Sent { devices } if devices >= 1),
        "{went:?}"
    );
    ui.request::<p::RoomJoin>(
        Some(&bob),
        JoinParams {
            id_or_alias: past.clone(),
            via: vec![],
        },
    )
    .await;
    super::joined_in_list(&mut ui, &bob, &past).await;
    let bobs_past = ui
        .subscribe::<p::Timeline>(Some(&bob), live_timeline(&past))
        .await;
    ui.wait(bobs_past, "Bob to read the past", |r| {
        state_of(r, "from before Bob").map(drop)
    })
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
    // A vote shows no message of its own to be answered on: it is said not to
    // have been sent, and holds nothing back.
    let session = ui
        .subscribe::<p::SessionStream>(Some(&alice), Empty {})
        .await;
    ui.request::<p::TimelineSend>(
        Some(&alice),
        SendParams {
            room_id: room_id.clone(),
            focus: Focus::Live,
            show_hidden: false,
            content: json!({
                "m.relates_to": { "rel_type": "m.reference", "event_id": event_id },
                "org.matrix.msc3381.poll.response": { "answers": ["a"] },
            }),
            event_type: Some("org.matrix.msc3381.poll.response".to_owned()),
            reply_to: None,
            txn_id: None,
        },
    )
    .await;
    ui.wait(session, "the vote to be told of", |r| {
        let dropped = r.value["dropped"].as_array()?;
        (dropped.last()?["what"] == "vote" && dropped.last()?["identityReplaced"] == true)
            .then_some(())
    })
    .await;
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
