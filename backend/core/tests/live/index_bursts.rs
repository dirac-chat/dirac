//! Every message of an encrypted room this device was there for goes into
//! the search index, however many came between two syncs, and those sent
//! while the app was closed go in once it runs again.

use std::collections::BTreeSet;

use matrix_sdk::ruma::{
    OwnedRoomId, UserId,
    api::client::room::create_room::v3::Request as CreateRoomRequest,
    events::{
        InitialStateEvent, room::encryption::RoomEncryptionEventContent,
        room::message::RoomMessageEventContent,
    },
};

use super::{
    Empty, JoinParams, PATIENCE, Ui, data_dir, live, login, p, sdk_client, start,
    stored_index_choice, tokio,
};

/// The bodies the account's index holds of `room_id`.
async fn bodies_now(ui: &mut Ui, account: &str, room_id: &str) -> BTreeSet<String> {
    let mut bodies = BTreeSet::new();
    let mut cursor = None;
    loop {
        // The index may be starting again (after a restart): asked again.
        let Ok(page) = ui
            .try_request::<p::SearchMessages>(
                Some(account),
                p::search::SearchParams {
                    filter: p::search::SearchFilter {
                        rooms: vec![room_id.to_owned()],
                        ..Default::default()
                    },
                    order: p::search::SearchOrder::Newest,
                    limit: 100,
                    cursor,
                },
            )
            .await
        else {
            tokio::time::sleep(std::time::Duration::from_millis(250)).await;
            return bodies;
        };
        bodies.extend(
            page.results
                .iter()
                .filter_map(|hit| hit.event["content"]["body"].as_str().map(str::to_owned)),
        );
        match page.next {
            Some(next) => cursor = Some(next),
            None => return bodies,
        }
    }
}

/// Waits until the index holds every one of `want`; says which never came.
pub(super) async fn index_has_all(
    ui: &mut Ui,
    account: &str,
    room_id: &str,
    want: &[String],
    what: &str,
) {
    let deadline = tokio::time::Instant::now() + PATIENCE;
    loop {
        let have = bodies_now(ui, account, room_id).await;
        let missing: Vec<&String> = want.iter().filter(|body| !have.contains(*body)).collect();
        if missing.is_empty() {
            return;
        }
        if tokio::time::Instant::now() > deadline {
            panic!(
                "{what}: {} of {} never reached the index: {missing:?}",
                missing.len(),
                want.len()
            );
        }
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    }
}

/// Sends `bodies` into `room` as fast as the homeserver takes them.
async fn burst(room: &matrix_sdk::Room, bodies: &[String]) {
    for body in bodies {
        room.send(RoomMessageEventContent::text_plain(body.as_str()))
            .await
            .expect("the writer sends");
    }
}

/// Accounts no other live test uses.
const INDEX_ACCOUNTS: std::ops::Range<usize> = 45..47;

/// An encrypted room the account is in, neither picked for its history nor
/// open, gets twenty messages at once while the app runs, then twenty more
/// while it is closed: each goes into the index.
#[tokio::test(flavor = "multi_thread")]
async fn a_burst_of_encrypted_messages_goes_into_the_index_whole() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(
        accounts.len() >= INDEX_ACCOUNTS.end,
        "this test needs {} accounts",
        INDEX_ACCOUNTS.end
    );
    let dir = data_dir("index-bursts");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &homeserver, &accounts[INDEX_ACCOUNTS.start]).await;
    stored_index_choice(&mut ui, &me, true).await;
    let index = ui
        .subscribe::<p::SearchIndexStream>(Some(&me), Empty {})
        .await;
    ui.wait(index, "the index to take messages", |r| {
        (r.value["settled"] == true
            && r.value["enabled"] == true
            && r.value.get("unavailable").is_none())
        .then_some(())
    })
    .await;

    // The writer's device was made after the account's: the room's keys
    // reach this one with the messages.
    let writer = sdk_client(&homeserver, &accounts[INDEX_ACCOUNTS.start + 1]).await;
    let mut request = CreateRoomRequest::new();
    request.name = Some("Burst vault".to_owned());
    request.invite = vec![UserId::parse(me.as_str()).expect("a user ID")];
    request.initial_state = vec![
        InitialStateEvent::with_empty_state_key(
            RoomEncryptionEventContent::with_recommended_defaults(),
        )
        .to_raw_any(),
    ];
    let room = writer
        .create_room(request)
        .await
        .expect("the writer makes the room");
    let room_id: OwnedRoomId = room.room_id().to_owned();
    ui.request::<p::RoomJoin>(
        Some(&me),
        JoinParams {
            id_or_alias: room_id.to_string(),
            via: vec![],
        },
    )
    .await;
    // The writer encrypts for the account's device once it sees it joined.
    let deadline = tokio::time::Instant::now() + PATIENCE;
    loop {
        writer
            .sync_once(
                matrix_sdk::config::SyncSettings::default()
                    .timeout(std::time::Duration::from_millis(500)),
            )
            .await
            .expect("the writer syncs");
        let joined = room
            .get_member_no_sync(&UserId::parse(me.as_str()).unwrap())
            .await
            .ok()
            .flatten()
            .is_some_and(|member| {
                *member.membership()
                    == matrix_sdk::ruma::events::room::member::MembershipState::Join
            });
        if joined {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "the account never joined"
        );
    }
    let first = vec!["vault opening".to_owned()];
    burst(&room, &first).await;
    index_has_all(&mut ui, &me, room_id.as_str(), &first, "the first message").await;

    // Twenty at once while the app runs: the sync brings the room with a
    // gap, the newest message only.
    let live_burst: Vec<String> = (1..=20).map(|n| format!("vault live {n}")).collect();
    burst(&room, &live_burst).await;
    index_has_all(
        &mut ui,
        &me,
        room_id.as_str(),
        &live_burst,
        "a burst while the app runs",
    )
    .await;

    // Twenty more while the app is closed.
    drop(ui);
    backend.shutdown().await;
    drop(backend);
    let closed_burst: Vec<String> = (1..=20)
        .map(|n| format!("vault while closed {n}"))
        .collect();
    burst(&room, &closed_burst).await;
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let accounts_sub = ui.subscribe::<p::Accounts>(None, Empty {}).await;
    ui.wait(accounts_sub, "the account restored", |r| {
        r.keyed
            .values()
            .any(|account| account["phase"] == "ready")
            .then_some(())
    })
    .await;
    index_has_all(
        &mut ui,
        &me,
        room_id.as_str(),
        &closed_burst,
        "a burst while the app was closed",
    )
    .await;
    drop(ui);
    backend.shutdown().await;
}
