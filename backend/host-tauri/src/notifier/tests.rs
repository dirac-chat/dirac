use dirac_protocol::{BackendError, ErrorCode};
use serde_json::json;

use super::*;

const ANA: &str = "@ana:example.org";
const BO: &str = "@bo:example.org";

fn room_at(id: &str, name: &str, notifications: u32, latest: Option<u64>) -> Value {
    let mut room = json!({
        "roomId": id,
        "name": name,
        "membership": "joined",
        "isDirect": id.starts_with("!dm"),
        "directTargets": [],
        "isSpace": false,
        "heroes": [],
        "joinedCount": 2,
        "invitedCount": 0,
        "encrypted": true,
        "encryptionKnown": true,
        "tombstoned": false,
        "unread": {
            "messages": notifications,
            "notifications": notifications,
            "mentions": 0,
            "muted": false,
            "local": false,
            "server": {"notifications": 0, "highlights": 0},
            "markedUnread": false,
            "dot": notifications > 0,
            "activity": notifications > 0,
            "listed": 0,
        },
        "hasActiveCall": false,
        "favorite": false,
        "lowPriority": false,
    });
    if let Some(ts) = latest {
        room["latest"] = json!({
            "eventId": "$latest",
            "sender": BO,
            "ts": ts,
            "body": {"t": "message", "eventType": "m.room.message", "content": {"body": "hi"}},
            "local": false,
            "failed": false,
        });
    }
    room
}

fn room(id: &str, name: &str, notifications: u32) -> Value {
    room_at(id, name, notifications, None)
}

fn invite(id: &str, name: &str) -> Value {
    let mut value = room(id, name, 0);
    value["membership"] = json!("invited");
    value
}

fn account_in(id: &str, phase: &str, slot: &str, sign_in: &str) -> Value {
    json!({
        "account": id,
        "slot": slot,
        "signIn": sign_in,
        "phase": phase,
        "userId": id,
        "displayName": "Ana Lima",
        "order": 0,
        "sync": "running",
        "unread": {"notifications": 0, "mentions": 0},
    })
}

fn account(id: &str, phase: &str) -> Value {
    account_in(id, phase, &format!("slot{id}"), "first")
}

fn slot(id: &str) -> String {
    format!("slot{id}")
}

fn notification(room_id: &str, event_id: &str) -> Notification {
    Notification {
        room_id: room_id.into(),
        event_id: event_id.into(),
        sender: BO.into(),
        sender_name: Some("Bo".into()),
        event_type: "m.room.message".into(),
        content: json!({"msgtype": "m.text", "body": "Lunch?"}),
        sound: true,
        highlight: false,
        matched: None,
        ts: None,
        shield: None,
        seq: None,
        room_name: None,
        text: "Lunch?".into(),
    }
}

/// One announced before its key came.
fn sealed(room_id: &str, event_id: &str) -> Notification {
    Notification {
        event_type: SEALED.into(),
        content: json!({}),
        text: "Encrypted message".into(),
        ..notification(room_id, event_id)
    }
}

fn session_value(loaded: bool) -> Value {
    json!({
        "userId": ANA,
        "deviceId": "DEVICEA",
        "homeserver": "https://example.org",
        "sync": "running",
        "roomListLoaded": loaded,
        "recovery": "unknown",
        "verified": false,
        "identityMissing": false,
    })
}

fn sent_at(mut notification: Notification, ts: u64) -> Notification {
    notification.ts = Some(ts);
    notification
}

fn rooms_known(rooms: Vec<Value>) -> AccountKnown {
    let mut known = AccountKnown::default();
    apply_rooms(&mut known, Some(Value::Array(rooms)), Vec::new());
    known
}

#[test]
fn a_room_is_settled_when_read_or_left() {
    let unread = RoomKnown {
        name: "Talk".into(),
        unread: true,
        count: 2,
        ..RoomKnown::default()
    };
    let read = RoomKnown {
        unread: false,
        count: 0,
        ..unread.clone()
    };
    assert!(room_settled(Some(&unread), Some(&read)));
    assert!(room_settled(Some(&unread), None));
    assert!(!room_settled(Some(&unread), Some(&unread)));
    // A count that only caught up late is not a read.
    assert!(!room_settled(Some(&read), Some(&read)));
    assert!(!room_settled(None, Some(&read)));
}

#[test]
fn reading_or_leaving_a_room_settles_it_and_invitations_go_when_none_is_left() {
    let mut known = rooms_known(vec![
        room("!a", "Alpha", 2),
        room("!b", "Beta", 1),
        invite("!i", "Invited"),
    ]);
    // Invitations there at the first snapshot are not news.
    assert!(known.new_invites().is_empty());
    let change = apply_rooms(
        &mut known,
        None,
        vec![
            json!({"op": "upsert", "value": room("!a", "Alpha", 0)}),
            json!({"op": "remove", "key": "!b"}),
            json!({"op": "remove", "key": "!i"}),
        ],
    );
    let mut settled = change.settled.clone();
    settled.sort();
    assert_eq!(settled, vec!["!a", "!b", "!i"]);
    assert!(change.invites_gone);
    // A new invitation is news once.
    apply_rooms(
        &mut known,
        None,
        vec![json!({"op": "upsert", "value": invite("!j", "Jazz")})],
    );
    assert_eq!(known.new_invites(), vec!["!j"]);
    known.seen_invites.insert("!j".into());
    assert!(known.new_invites().is_empty());
}

#[test]
fn a_snapshot_that_drops_a_room_settles_it() {
    let mut known = rooms_known(vec![room("!a", "Alpha", 0), room("!b", "Beta", 0)]);
    let change = apply_rooms(
        &mut known,
        Some(json!([room("!a", "Alpha", 0)])),
        Vec::new(),
    );
    assert_eq!(change.settled, vec!["!b"]);
    assert!(!change.invites_gone);
}

#[test]
fn accounts_follow_their_phase_sign_in_and_removal() {
    let mut cleaning = account(BO, "ready");
    cleaning["cleaning"] = json!({"removing": false, "running": true});
    let (seen, staying) = apply_accounts(
        [ANA.to_owned(), "@gone:example.org".to_owned()].into_iter(),
        Some(json!([account(ANA, "ready"), account(BO, "restoring")])),
        Vec::new(),
    );
    let of = |who: &str| seen.iter().find(|(a, _)| a == who).unwrap().1.clone();
    assert!(of(ANA).unwrap().ready);
    assert_eq!(of(ANA).unwrap().slot, slot(ANA));
    assert_eq!(of(ANA).unwrap().sign_in.as_deref(), Some("first"));
    assert!(!of(BO).unwrap().ready);
    assert_eq!(of("@gone:example.org"), None);
    // A restoring account stays; one being signed out does not.
    assert_eq!(staying, Some(HashSet::from([slot(ANA), slot(BO)])));
    let (seen, staying) = apply_accounts(
        [ANA.to_owned()].into_iter(),
        None,
        vec![
            json!({"op": "remove", "key": ANA}),
            json!({"op": "upsert", "value": cleaning}),
        ],
    );
    assert_eq!(seen[0], (ANA.to_owned(), None));
    assert!(seen[1].1.as_ref().unwrap().leaving);
    assert_eq!(staying, None);
}

#[test]
fn closing_picks_what_it_names() {
    let a = Key::Room {
        account: ANA.into(),
        room_id: "!a".into(),
    };
    let invites = Key::Invites {
        account: ANA.into(),
    };
    let other = Key::Room {
        account: BO.into(),
        room_id: "!a".into(),
    };
    let rooms = Close::Rooms {
        account: ANA.into(),
        room_ids: vec!["!a".into()],
    };
    assert!(rooms.matches(&a) && !rooms.matches(&other) && !rooms.matches(&invites));
    let account = Close::Account {
        account: ANA.into(),
    };
    assert!(account.matches(&a) && account.matches(&invites) && !account.matches(&other));
    assert!(
        Close::Invites {
            account: ANA.into()
        }
        .matches(&invites)
    );
    assert!(Close::All.matches(&other));
    // What an earlier run left is the platform's to find.
    let left = Close::LeftOver {
        account: ANA.into(),
        unread: Vec::new(),
        before: 0,
    };
    assert!(!left.matches(&a));
}

fn state_with(rooms: Vec<Value>) -> State {
    let mut state = State::default();
    let mut known = rooms_known(rooms);
    known.name = "Ana Lima".into();
    known.slot = slot(ANA);
    state.accounts.insert(ANA.into(), known);
    state
}

#[test]
fn an_announced_event_is_shown_once_and_never_for_the_room_in_front() {
    let mut state = state_with(vec![room("!dm", "Bo", 3), room("!a", "Alpha", 1)]);
    let event = notification("!dm", "$1");
    let Decision::Show(Shown::Message {
        room_name,
        direct,
        unread,
        account_name,
        ..
    }) = decide(&state, ANA, &event, false, 1)
    else {
        panic!("not shown");
    };
    assert_eq!(room_name.as_deref(), Some("Bo"));
    assert!(direct);
    assert_eq!(unread, 3);
    assert_eq!(account_name, "Ana Lima");

    // Shown already, in this run or an earlier one.
    state.ledger.record(&slot(ANA), "$1", 1, false);
    assert_eq!(decide(&state, ANA, &event, false, 1), Decision::Skip);

    // The room in front, while the app is on screen: seen, not shown.
    let event = notification("!a", "$2");
    state.focus = Focus {
        account: Some(ANA.into()),
        room_id: Some("!a".into()),
        inbox: false,
    };
    assert_eq!(decide(&state, ANA, &event, true, 1), Decision::Seen);
    // The same room while the app is away is shown.
    assert!(matches!(
        decide(&state, ANA, &event, false, 1),
        Decision::Show(_)
    ));
    // Another account's room of the same ID is not in front.
    state.focus.account = Some(BO.into());
    assert!(matches!(
        decide(&state, ANA, &event, true, 1),
        Decision::Show(_)
    ));
    // The inbox's notifications show every room's.
    state.focus = Focus {
        account: Some(ANA.into()),
        room_id: None,
        inbox: true,
    };
    assert_eq!(decide(&state, ANA, &event, true, 1), Decision::Seen);

    // Notifications off, or an account not followed: nothing.
    state.focus = Focus::default();
    state.settings.enabled = false;
    assert_eq!(decide(&state, ANA, &event, false, 1), Decision::Skip);
    state.settings.enabled = true;
    assert_eq!(decide(&state, BO, &event, false, 1), Decision::Skip);
}

#[test]
fn a_new_sign_in_of_the_same_user_does_not_inherit_what_was_shown() {
    let mut state = state_with(vec![room("!a", "Alpha", 1)]);
    state.ledger.record("an-earlier-slot", "$1", 1, false);
    assert!(matches!(
        decide(&state, ANA, &notification("!a", "$1"), false, 1),
        Decision::Show(_)
    ));
}

#[test]
fn an_event_in_a_room_not_known_yet_is_shown_without_a_name() {
    let state = state_with(Vec::new());
    let Decision::Show(Shown::Message {
        room_name, unread, ..
    }) = decide(&state, ANA, &notification("!new", "$1"), false, 1)
    else {
        panic!("not shown");
    };
    assert_eq!(room_name, None);
    assert_eq!(unread, 1);
}

#[test]
fn the_time_an_event_carries_never_hides_it_after_a_read() {
    let now = now_ms();
    // Read at an event from a homeserver whose clock runs ahead.
    let mut known = rooms_known(vec![room_at("!a", "Alpha", 2, Some(now + 300_000))]);
    apply_rooms(
        &mut known,
        None,
        vec![json!({"op": "upsert", "value": room_at("!a", "Alpha", 0, Some(now + 300_000))})],
    );
    let mut state = State::default();
    known.slot = slot(ANA);
    state.accounts.insert(ANA.into(), known);
    // A message the backend announces after the read, from a homeserver
    // whose clock runs behind: the backend found it unread.
    let behind = sent_at(notification("!a", "$behind"), now - 300_000);
    assert!(matches!(
        decide(&state, ANA, &behind, false, 1),
        Decision::Show(_)
    ));
}

#[test]
fn an_announcement_heard_after_the_read_of_its_event_is_old_news() {
    // The room is read at its newest event, `$latest`; that event's
    // announcement, sent before the read, reaches the notifier after it.
    let mut known = rooms_known(vec![room_at("!a", "Alpha", 1, Some(500))]);
    apply_rooms(
        &mut known,
        None,
        vec![json!({"op": "upsert", "value": room_at("!a", "Alpha", 0, Some(500))})],
    );
    let mut state = State::default();
    known.slot = slot(ANA);
    state.accounts.insert(ANA.into(), known);
    let late = notification("!a", "$latest");
    assert_eq!(decide(&state, ANA, &late, false, 1), Decision::Skip);
    // Another event of the room is news, whatever its time.
    let other = sent_at(notification("!a", "$other"), 400);
    assert!(matches!(
        decide(&state, ANA, &other, false, 1),
        Decision::Show(_)
    ));
}

/// A room's state with what it took in of the room's notifications.
fn room_told(id: &str, notifications: u32, told: u64) -> Value {
    let mut room = room_at(id, "Alpha", notifications, Some(500));
    room["unread"]["told"] = json!(told);
    room
}

fn numbered(room_id: &str, event_id: &str, seq: u64) -> Notification {
    Notification {
        seq: Some(seq),
        ..notification(room_id, event_id)
    }
}

#[test]
fn a_numbered_announcement_is_old_news_once_a_read_took_it_in_whatever_order() {
    let state_after = |rooms: Vec<Value>| {
        let mut known = rooms_known(vec![room_told("!a", 2, 4)]);
        apply_rooms(
            &mut known,
            None,
            rooms
                .into_iter()
                .map(|room| json!({"op": "upsert", "value": room}))
                .collect(),
        );
        let mut state = State::default();
        known.slot = slot(ANA);
        state.accounts.insert(ANA.into(), known);
        state
    };
    // Read, taking in notifications up to 7: an older event's announcement
    // (not the room's newest), heard after the read, is old news.
    let state = state_after(vec![room_told("!a", 0, 7)]);
    assert_eq!(
        decide(&state, ANA, &numbered("!a", "$older", 6), false, 1),
        Decision::Skip
    );
    assert_eq!(
        decide(&state, ANA, &numbered("!a", "$at", 7), false, 1),
        Decision::Skip
    );
    // Told after the read: news.
    assert!(matches!(
        decide(&state, ANA, &numbered("!a", "$after", 8), false, 1),
        Decision::Show(_)
    ));
    // Another room's numbers say nothing of this one.
    assert!(matches!(
        decide(&state, ANA, &numbered("!b", "$elsewhere", 3), false, 1),
        Decision::Show(_)
    ));
    // A state that still has something unread reads nothing up to it.
    let state = state_after(vec![room_told("!a", 1, 7)]);
    assert!(matches!(
        decide(&state, ANA, &numbered("!a", "$older", 6), false, 1),
        Decision::Show(_)
    ));
    // Without a number (an older backend): as before.
    let state = state_after(vec![room_told("!a", 0, 7)]);
    assert!(matches!(
        decide(&state, ANA, &notification("!a", "$plain"), false, 1),
        Decision::Show(_)
    ));
}

#[test]
fn a_numbered_announcement_heard_before_the_read_shows_and_the_read_closes_it() {
    let recorder = Arc::new(Recorder::default());
    let notifier = Notifier::new(recorder.clone(), Trigger::Native, None);
    tauri::async_runtime::block_on(async {
        following(
            &notifier,
            vec![account(ANA, "ready")],
            json!([room_told("!a", 1, 4)]),
        )
        .await;
        let notifications = sub_of(&notifier, "notifications", ANA);
        let rooms = sub_of(&notifier, "rooms", ANA);
        // Announcement first, then the read that took it in.
        notifier
            .take_in(snap(
                notifications,
                serde_json::to_value(numbered("!a", "$first", 5)).unwrap(),
            ))
            .await;
        assert_eq!(recorder.shown.lock().unwrap().len(), 1);
        notifier
            .take_in(diff(
                rooms,
                vec![json!({"op": "upsert", "value": room_told("!a", 0, 5)})],
            ))
            .await;
        assert!(recorder.closed.lock().unwrap().iter().any(|close| matches!(
            close,
            Close::Rooms { room_ids, .. } if room_ids == &vec!["!a".to_owned()]
        )));
        // The read first, then an announcement it took in: nothing shows.
        notifier
            .take_in(snap(
                notifications,
                serde_json::to_value(numbered("!a", "$second", 5)).unwrap(),
            ))
            .await;
        assert_eq!(recorder.shown.lock().unwrap().len(), 1);
        // One told after the read shows.
        notifier
            .take_in(snap(
                notifications,
                serde_json::to_value(numbered("!a", "$third", 6)).unwrap(),
            ))
            .await;
        assert_eq!(recorder.shown.lock().unwrap().len(), 2);
    });
}

/// An output that writes down what it is asked, and can hold shows.
#[derive(Default)]
struct Recorder {
    shown: Mutex<Vec<Shown>>,
    closed: Mutex<Vec<Close>>,
    forgotten: Mutex<Vec<Forget>>,
    in_front: std::sync::atomic::AtomicBool,
    /// When set, a show waits for a permit.
    gate: Option<Arc<tokio::sync::Semaphore>>,
    /// The system keeps showing what it is asked to close.
    closes_fail: std::sync::atomic::AtomicBool,
    /// How many times what messages say was taken out.
    texts_hidden: std::sync::atomic::AtomicUsize,
    /// Whether an account was said to be signed in, each time.
    signed_in: Mutex<Vec<bool>>,
    /// How many of the next text removals Android does not take.
    hides_refused: std::sync::atomic::AtomicUsize,
    /// The system shows pushes by itself, as iOS does.
    pushes: bool,
    badges: Mutex<Vec<u32>>,
}

impl Output for Recorder {
    fn shows_pushes(&self) -> bool {
        self.pushes
    }

    fn badge(&self, count: u32) {
        self.badges.lock().unwrap().push(count);
    }

    fn show<'a>(&'a self, shown: &'a Shown, _: Settings) -> BoxFuture<'a, Result<(), String>> {
        self.shown.lock().unwrap().push(shown.clone());
        let gate = self.gate.clone();
        Box::pin(async move {
            if let Some(gate) = gate {
                gate.acquire().await.unwrap().forget();
            }
            Ok(())
        })
    }

    fn close<'a>(&'a self, close: &'a Close) -> BoxFuture<'a, Result<(), String>> {
        self.closed.lock().unwrap().push(close.clone());
        let fails = self.closes_fail.load(std::sync::atomic::Ordering::SeqCst);
        Box::pin(async move {
            if fails {
                Err("still shown".to_owned())
            } else {
                Ok(())
            }
        })
    }

    fn forget<'a>(&'a self, forget: &'a Forget) -> BoxFuture<'a, Result<(), String>> {
        self.forgotten.lock().unwrap().push(forget.clone());
        Box::pin(async { Ok(()) })
    }

    fn hide_text(&self) -> BoxFuture<'_, Result<(), String>> {
        use std::sync::atomic::Ordering;
        self.texts_hidden.fetch_add(1, Ordering::SeqCst);
        let refused = self
            .hides_refused
            .try_update(Ordering::SeqCst, Ordering::SeqCst, |n| n.checked_sub(1))
            .is_ok();
        Box::pin(async move {
            if refused {
                Err("not taken".to_owned())
            } else {
                Ok(())
            }
        })
    }

    fn signed_in(&self, any: bool) {
        self.signed_in.lock().unwrap().push(any);
    }

    fn in_front(&self) -> bool {
        self.in_front.load(std::sync::atomic::Ordering::SeqCst)
    }
}

/// The subscription a notifier made for `stream` of `account`.
fn sub_of(notifier: &Notifier, stream: &str, account: &str) -> u32 {
    try_sub_of(notifier, stream, account).unwrap_or_else(|| panic!("no {stream} subscription"))
}

fn try_sub_of(notifier: &Notifier, stream: &str, account: &str) -> Option<u32> {
    let state = notifier.state.lock().unwrap();
    state
        .subs
        .iter()
        .find(|(_, sub)| match sub {
            Sub::Account(a, s) => *s == stream && a == account,
            Sub::Accounts => stream == "accounts",
        })
        .map(|(id, _)| *id)
}

fn snap(sub: u32, data: Value) -> Down {
    Down::Snap {
        sub,
        seq: 0,
        data,
        partial: false,
    }
}

fn diff(sub: u32, ops: Vec<Value>) -> Down {
    Down::Diff { sub, seq: 1, ops }
}

fn ended(sub: u32) -> Down {
    Down::End {
        sub,
        error: BackendError::new(ErrorCode::Network, "gone"),
    }
}

fn temp_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("dirac-notifier-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    dir
}

/// A notifier following `accounts`, each with `rooms`, its first sync in.
async fn following(notifier: &Arc<Notifier>, accounts: Vec<Value>, rooms: Value) -> u32 {
    let id = notifier.state.lock().unwrap().subscribe(Sub::Accounts);
    let names: Vec<String> = accounts
        .iter()
        .map(|a| a["account"].as_str().unwrap().to_owned())
        .collect();
    notifier.take_in(snap(id, Value::Array(accounts))).await;
    for who in names {
        if let Some(rooms_sub) = try_sub_of(notifier, "rooms", &who) {
            notifier.take_in(snap(rooms_sub, rooms.clone())).await;
        }
        if try_sub_of(notifier, "session", &who).is_some() {
            // The first sync is in; what an earlier run left is not looked
            // at here.
            notifier
                .state
                .lock()
                .unwrap()
                .accounts
                .get_mut(&who)
                .unwrap()
                .loaded = true;
        }
    }
    id
}

/// The number on the icon sums the accounts that notify here, from their
/// rooms while they sync and from their pushes while they do not, and is
/// known to a run that a push starts.
#[test]
fn on_ios_the_icon_counts_what_every_account_has_unread() {
    let dir = temp_dir("badge");
    let ios = || {
        Arc::new(Recorder {
            pushes: true,
            ..Recorder::default()
        })
    };
    let recorder = ios();
    let last = |recorder: &Recorder| recorder.badges.lock().unwrap().last().copied();
    let notifier = Notifier::new(recorder.clone(), Trigger::Native, Some(dir.clone()));
    tauri::async_runtime::block_on(async {
        let accounts = vec![account(ANA, "ready"), account(BO, "ready")];
        following(&notifier, accounts.clone(), json!([])).await;
        let rooms = sub_of(&notifier, "rooms", ANA);
        let ana = json!([
            room("!a", "Alpha", 3),
            room("!b", "Beta", 0),
            invite("!i", "I")
        ]);
        notifier.take_in(snap(rooms, ana)).await;
        // One for a room, whatever it holds, and one for an invitation.
        assert_eq!(last(&recorder), Some(2));
        notifier.counted(BO, 4);
        assert_eq!(last(&recorder), Some(6));
        // The same again asks nothing of the system, but after a push it may
        // have changed.
        let asked = recorder.badges.lock().unwrap().len();
        notifier.show_count();
        assert_eq!(recorder.badges.lock().unwrap().len(), asked);
        notifier.show_count_again();
        assert_eq!(recorder.badges.lock().unwrap().len(), asked + 1);
        notifier.set_quiet(vec![BO.to_owned()]).await;
        assert_eq!(last(&recorder), Some(2));
        notifier.set_quiet(Vec::new()).await;
        notifier.set_enabled(false).await;
        assert_eq!(last(&recorder), Some(0));
        notifier.set_enabled(true).await;

        // A later run, before its first sync: what the rooms said then is
        // older than what the pushes did.
        let recorder = ios();
        let notifier = Notifier::new(recorder.clone(), Trigger::Native, Some(dir.clone()));
        let id = notifier.state.lock().unwrap().subscribe(Sub::Accounts);
        notifier.take_in(snap(id, json!(accounts))).await;
        assert_eq!(last(&recorder), Some(6));
        let rooms = sub_of(&notifier, "rooms", ANA);
        notifier.take_in(snap(rooms, json!([]))).await;
        assert_eq!(last(&recorder), Some(6));
        // Signed out: it counts for nothing.
        notifier
            .take_in(diff(id, vec![json!({"op": "remove", "key": BO})]))
            .await;
        assert_eq!(last(&recorder), Some(2));
    });
    let _ = std::fs::remove_dir_all(dir);
}

/// iOS shows an invitation's push by its room: it goes once the invitation is
/// answered. Elsewhere the account's invitations have their own notification.
#[test]
fn on_ios_an_answered_invitation_takes_its_notification_along() {
    for pushes in [true, false] {
        let dir = temp_dir("answered");
        let recorder = Arc::new(Recorder {
            pushes,
            ..Recorder::default()
        });
        let notifier = Notifier::new(recorder.clone(), Trigger::Native, Some(dir.clone()));
        tauri::async_runtime::block_on(async {
            let rooms = json!([invite("!i", "Invited"), invite("!j", "Jazz")]);
            following(&notifier, vec![account(ANA, "ready")], rooms).await;
            assert_eq!(notifier.is_invited(ANA, "!i"), Some(true));
            assert_eq!(notifier.is_invited(ANA, "!new"), None);
            let rooms = sub_of(&notifier, "rooms", ANA);
            recorder.closed.lock().unwrap().clear();
            let joined = json!({"op": "upsert", "value": room("!i", "Invited", 0)});
            notifier.take_in(diff(rooms, vec![joined])).await;
            let close = Close::Rooms {
                account: ANA.into(),
                room_ids: vec!["!i".into()],
            };
            assert_eq!(recorder.closed.lock().unwrap().contains(&close), pushes);
        });
        let _ = std::fs::remove_dir_all(dir);
    }
}

/// A push arrives while the app is on screen: iOS shows it, but for what the
/// user has in front of them, and what does not notify here.
#[test]
fn on_ios_a_push_shows_over_the_app_but_for_the_room_in_front() {
    let dir = temp_dir("over");
    let recorder = Arc::new(Recorder {
        pushes: true,
        ..Recorder::default()
    });
    let notifier = Notifier::new(recorder.clone(), Trigger::Native, Some(dir.clone()));
    tauri::async_runtime::block_on(async {
        let rooms = json!([room("!a", "Alpha", 0)]);
        let accounts = vec![account(ANA, "ready"), account(BO, "ready")];
        following(&notifier, accounts, rooms).await;
        notifier.set_focus(Focus {
            account: Some(ANA.into()),
            room_id: Some("!a".into()),
            inbox: false,
        });
        assert!(
            notifier.may_show_over_the_app(ANA, Some("!a")),
            "off screen"
        );
        recorder
            .in_front
            .store(true, std::sync::atomic::Ordering::SeqCst);
        assert!(!notifier.may_show_over_the_app(ANA, Some("!a")));
        assert!(notifier.may_show_over_the_app(ANA, Some("!b")));
        assert!(notifier.may_show_over_the_app(BO, Some("!a")));
        notifier.set_quiet(vec![BO.to_owned()]).await;
        assert!(!notifier.may_show_over_the_app(BO, Some("!a")));

        // What was told, or seen in the room in front, stays; an account not
        // known yet cannot be told of.
        let notifications = sub_of(&notifier, "notifications", ANA);
        let event = serde_json::to_value(notification("!a", "$1")).unwrap();
        notifier.take_in(snap(notifications, event)).await;
        assert!(notifier.was_told(ANA, "$1"));
        assert!(!notifier.was_told(ANA, "$2"));
        assert!(notifier.was_told("@new:example.org", "$2"));
    });
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn on_android_the_notifier_follows_every_account_by_itself() {
    let dir = temp_dir("native");
    let recorder = Arc::new(Recorder::default());
    let notifier = Notifier::new(recorder.clone(), Trigger::Native, Some(dir.clone()));
    tauri::async_runtime::block_on(async {
        let accounts = following(
            &notifier,
            vec![account(ANA, "ready"), account(BO, "ready")],
            json!([room("!dm", "Bo", 0), room("!a", "Alpha", 0)]),
        )
        .await;

        // An event for each account, in a room both are in.
        for who in [ANA, BO] {
            let notifications = sub_of(&notifier, "notifications", who);
            notifier
                .take_in(snap(
                    notifications,
                    serde_json::to_value(notification("!a", "$1")).unwrap(),
                ))
                .await;
        }
        let shown = recorder.shown.lock().unwrap().clone();
        assert_eq!(shown.len(), 2);
        assert_eq!(
            shown.iter().filter_map(Shown::key).collect::<Vec<_>>(),
            vec![
                Key::Room {
                    account: ANA.into(),
                    room_id: "!a".into()
                },
                Key::Room {
                    account: BO.into(),
                    room_id: "!a".into()
                },
            ]
        );

        // Announced again, by a push after the sync: not shown again.
        let notifications = sub_of(&notifier, "notifications", ANA);
        notifier
            .take_in(snap(
                notifications,
                serde_json::to_value(notification("!a", "$1")).unwrap(),
            ))
            .await;
        assert_eq!(recorder.shown.lock().unwrap().len(), 2);

        // A new invitation is shown.
        let rooms = sub_of(&notifier, "rooms", ANA);
        notifier
            .take_in(diff(
                rooms,
                vec![json!({"op": "upsert", "value": invite("!j", "Jazz club")})],
            ))
            .await;
        assert_eq!(
            recorder.shown.lock().unwrap().last(),
            Some(&Shown::Invites {
                account: ANA.into(),
                account_name: "Ana Lima".into(),
                // Bo is signed in too, under the same display name.
                account_label: Some(ANA.into()),
                new: vec!["Jazz club".into()],
            })
        );

        // The room is read: its notification goes.
        notifier
            .take_in(diff(
                rooms,
                vec![json!({"op": "upsert", "value": room("!a", "Alpha", 1)})],
            ))
            .await;
        notifier
            .take_in(diff(
                rooms,
                vec![json!({"op": "upsert", "value": room("!a", "Alpha", 0)})],
            ))
            .await;
        assert_eq!(
            recorder.closed.lock().unwrap().last(),
            Some(&Close::Rooms {
                account: ANA.into(),
                room_ids: vec!["!a".into()]
            })
        );

        // An account that signs out takes its notifications with it.
        notifier
            .take_in(diff(accounts, vec![json!({"op": "remove", "key": BO})]))
            .await;
        assert_eq!(
            recorder.closed.lock().unwrap().last(),
            Some(&Close::Account { account: BO.into() })
        );

        // Off takes every notification away, and is kept for the next run.
        notifier
            .set_settings(Settings {
                enabled: false,
                ..Settings::default()
            })
            .await;
        assert_eq!(recorder.closed.lock().unwrap().last(), Some(&Close::All));
    });

    // The next run remembers what was shown and the switch.
    let next = Notifier::new(
        Arc::new(Recorder::default()),
        Trigger::Native,
        Some(dir.clone()),
    );
    {
        let state = next.state.lock().unwrap();
        assert!(state.ledger.get(&slot(ANA), "$1", now_ms()).is_some());
        assert!(
            state.ledger.get(&slot(BO), "$1", now_ms()).is_none(),
            "a removed account is forgotten"
        );
        assert!(!state.settings.enabled);
    }
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn an_account_removed_while_the_app_did_not_run_leaves_nothing_behind() {
    let dir = temp_dir("removed");
    let file = dir.join(LEDGER_FILE);
    let mut ledger = Ledger::default();
    ledger.record(&slot(ANA), "$1", now_ms(), false);
    ledger.record(&slot(BO), "$2", now_ms(), false);
    ledger.record("a-signed-out-slot", "$3", now_ms(), false);
    ledger.save(&file).unwrap();
    let notifier = Notifier::new(
        Arc::new(Recorder::default()),
        Trigger::Native,
        Some(dir.clone()),
    );
    let mut leaving = account(BO, "ready");
    leaving["cleaning"] = json!({"removing": false, "running": true});
    tauri::async_runtime::block_on(async {
        // The first snapshot of this run: one account still restoring, one
        // being signed out, one gone.
        let id = notifier.state.lock().unwrap().subscribe(Sub::Accounts);
        notifier
            .take_in(snap(id, json!([account(ANA, "restoring"), leaving])))
            .await;
    });
    let on_disk = Ledger::load(&file, now_ms());
    assert!(on_disk.get(&slot(ANA), "$1", now_ms()).is_some());
    assert!(on_disk.get(&slot(BO), "$2", now_ms()).is_none());
    assert!(on_disk.get("a-signed-out-slot", "$3", now_ms()).is_none());
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn a_blank_login_and_an_account_on_its_way_out_are_not_signed_in() {
    let recorder = Arc::new(Recorder::default());
    let notifier = Notifier::new(recorder.clone(), Trigger::Native, None);
    let blank = || account_in("pending:slot2", "pending", "slot2", "none");
    let leaving = || {
        let mut leaving = account(ANA, "ready");
        leaving["cleaning"] = json!({"removing": false, "running": true});
        leaving
    };
    let said = || recorder.signed_in.lock().unwrap().last().copied();
    tauri::async_runtime::block_on(async {
        let id = notifier.state.lock().unwrap().subscribe(Sub::Accounts);
        for (accounts, any) in [
            (json!([blank()]), false),
            (json!([account(ANA, "restoring"), blank()]), true),
            (json!([leaving(), blank()]), false),
            (json!([account(ANA, "ready"), account(BO, "ready")]), true),
            (json!([leaving(), account(BO, "ready")]), true),
            (json!([blank()]), false),
            (json!([]), false),
        ] {
            let what = accounts.to_string();
            notifier.take_in(snap(id, accounts)).await;
            assert_eq!(said(), Some(any), "{what}");
        }
    });
}

#[test]
fn in_the_linux_app_only_what_the_page_names_is_shown_and_nothing_is_kept() {
    let dir = temp_dir("page");
    let recorder = Arc::new(Recorder::default());
    let notifier = Notifier::new(recorder.clone(), Trigger::Page, Some(dir.clone()));
    tauri::async_runtime::block_on(async {
        // Off until the page says.
        assert!(!notifier.settings().enabled);
        following(
            &notifier,
            vec![account(ANA, "ready")],
            json!([room("!a", "Alpha", 1)]),
        )
        .await;
        // The session stream only tells whether this device is verified:
        // nothing is closed by what an earlier run left.
        let sessions = sub_of(&notifier, "session", ANA);
        notifier.take_in(snap(sessions, session_value(true))).await;
        tokio::time::sleep(LEFT_OVER_DELAY + Duration::from_millis(200)).await;
        assert!(recorder.closed.lock().unwrap().is_empty());
        let notifications = sub_of(&notifier, "notifications", ANA);
        notifier
            .take_in(snap(
                notifications,
                serde_json::to_value(notification("!a", "$1")).unwrap(),
            ))
            .await;
        // Announced, not asked for: nothing.
        assert!(recorder.shown.lock().unwrap().is_empty());
        assert!(notifier.show_event(ANA, "!a", "$1").await.is_err());
        notifier.set_enabled(true).await;
        notifier.show_event(ANA, "!a", "$1").await.unwrap();
        assert_eq!(recorder.shown.lock().unwrap().len(), 1);
        // An event the backend did not announce.
        assert!(notifier.show_event(ANA, "!a", "$2").await.is_err());
        // A new invitation is shown when the page asks, and only then.
        let rooms = sub_of(&notifier, "rooms", ANA);
        notifier
            .take_in(diff(
                rooms,
                vec![json!({"op": "upsert", "value": invite("!j", "Jazz club")})],
            ))
            .await;
        assert_eq!(recorder.shown.lock().unwrap().len(), 1);
        notifier.show_invites(ANA).await.unwrap();
        assert_eq!(recorder.shown.lock().unwrap().len(), 2);
        assert!(notifier.show_invites(ANA).await.is_err());
    });
    // Linux keeps no record of the events it showed.
    assert!(!dir.exists());
}

#[test]
fn a_page_request_for_a_room_read_since_shows_nothing() {
    let recorder = Arc::new(Recorder::default());
    let notifier = Notifier::new(recorder.clone(), Trigger::Page, None);
    tauri::async_runtime::block_on(async {
        notifier.set_enabled(true).await;
        following(
            &notifier,
            vec![account(ANA, "ready")],
            json!([room("!a", "Alpha", 1)]),
        )
        .await;
        let notifications = sub_of(&notifier, "notifications", ANA);
        notifier
            .take_in(snap(
                notifications,
                serde_json::to_value(notification("!a", "$1")).unwrap(),
            ))
            .await;
        // Read elsewhere before the page's request is handled.
        let rooms = sub_of(&notifier, "rooms", ANA);
        notifier
            .take_in(diff(
                rooms,
                vec![json!({"op": "upsert", "value": room("!a", "Alpha", 0)})],
            ))
            .await;
        assert!(notifier.show_event(ANA, "!a", "$1").await.is_err());
        assert!(recorder.shown.lock().unwrap().is_empty());
    });
}

#[test]
fn switching_off_wins_over_a_show_waiting_for_its_turn() {
    let gate = Arc::new(tokio::sync::Semaphore::new(0));
    let recorder = Arc::new(Recorder {
        gate: Some(gate.clone()),
        ..Recorder::default()
    });
    let notifier = Notifier::new(recorder.clone(), Trigger::Page, None);
    tauri::async_runtime::block_on(async {
        notifier.set_enabled(true).await;
        following(
            &notifier,
            vec![account(ANA, "ready")],
            json!([room("!a", "Alpha", 1), room("!b", "Beta", 1)]),
        )
        .await;
        let notifications = sub_of(&notifier, "notifications", ANA);
        for (room_id, event) in [("!a", "$1"), ("!b", "$2")] {
            notifier
                .take_in(snap(
                    notifications,
                    serde_json::to_value(notification(room_id, event)).unwrap(),
                ))
                .await;
        }
        // The first show holds the turn; the second waits for it.
        let first = tauri::async_runtime::spawn({
            let notifier = notifier.clone();
            async move { notifier.show_event(ANA, "!a", "$1").await }
        });
        while recorder.shown.lock().unwrap().is_empty() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let second = tauri::async_runtime::spawn({
            let notifier = notifier.clone();
            async move { notifier.show_event(ANA, "!b", "$2").await }
        });
        tokio::time::sleep(Duration::from_millis(50)).await;
        let off = tauri::async_runtime::spawn({
            let notifier = notifier.clone();
            async move { notifier.set_enabled(false).await }
        });
        // The switch is off at once, before it gets its turn.
        while notifier.settings().enabled {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        gate.add_permits(10);
        first.await.unwrap().unwrap();
        assert!(second.await.unwrap().is_err());
        off.await.unwrap();
        assert_eq!(recorder.shown.lock().unwrap().len(), 1);
        assert_eq!(recorder.closed.lock().unwrap().last(), Some(&Close::All));
    });
}

#[test]
fn an_ended_stream_is_followed_again_and_a_new_sign_in_anew() {
    let recorder = Arc::new(Recorder::default());
    let notifier = Notifier::new(recorder.clone(), Trigger::Native, None);
    tauri::async_runtime::block_on(async {
        let accounts = following(
            &notifier,
            vec![account(ANA, "ready")],
            json!([room("!a", "Alpha", 0)]),
        )
        .await;
        let notifications = sub_of(&notifier, "notifications", ANA);
        notifier.take_in(ended(notifications)).await;
        assert_eq!(try_sub_of(&notifier, "notifications", ANA), None);
        tokio::time::sleep(RETRY_FIRST + Duration::from_millis(300)).await;
        let again = sub_of(&notifier, "notifications", ANA);
        assert_ne!(again, notifications);
        notifier
            .take_in(snap(
                again,
                serde_json::to_value(notification("!a", "$1")).unwrap(),
            ))
            .await;
        assert_eq!(recorder.shown.lock().unwrap().len(), 1);

        // Signed in again as the same user: followed anew, the old session's
        // notifications gone.
        let rooms = sub_of(&notifier, "rooms", ANA);
        notifier
            .take_in(diff(
                accounts,
                vec![json!({"op": "upsert", "value": account_in(ANA, "ready", "slot2", "second")})],
            ))
            .await;
        assert_eq!(
            recorder.closed.lock().unwrap().last(),
            Some(&Close::Account {
                account: ANA.into()
            })
        );
        assert_ne!(sub_of(&notifier, "rooms", ANA), rooms);
        let state = notifier.state.lock().unwrap();
        let known = &state.accounts[ANA];
        assert_eq!(known.sign_in.as_deref(), Some("second"));
        assert_eq!(known.slot, "slot2");
    });
}

#[test]
fn switched_off_in_an_earlier_run_closes_what_it_left_at_start() {
    let dir = temp_dir("off-at-start");
    ledger::write_private(
        &dir.join(SETTINGS_FILE),
        br#"{"enabled":false,"sound":true,"content":true}"#,
    )
    .unwrap();
    let recorder = Arc::new(Recorder::default());
    let notifier = Notifier::new(recorder.clone(), Trigger::Native, Some(dir.clone()));
    tauri::async_runtime::block_on(async {
        // A backend that cannot be reached yet: the switch still applies.
        notifier.start(Box::new(|_| Box::pin(async { Err("not yet".to_owned()) })));
        for _ in 0..100 {
            if !recorder.closed.lock().unwrap().is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    });
    assert_eq!(recorder.closed.lock().unwrap().first(), Some(&Close::All));
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn what_an_earlier_run_left_is_closed_for_this_sign_in_only() {
    let recorder = Arc::new(Recorder::default());
    let notifier = Notifier::new(recorder.clone(), Trigger::Native, None);
    tauri::async_runtime::block_on(async {
        let id = notifier.state.lock().unwrap().subscribe(Sub::Accounts);
        notifier
            .take_in(snap(id, json!([account(ANA, "ready")])))
            .await;
        let rooms = sub_of(&notifier, "rooms", ANA);
        notifier
            .take_in(snap(
                rooms,
                json!([room("!a", "Alpha", 1), room("!b", "Beta", 0)]),
            ))
            .await;
        let session = sub_of(&notifier, "session", ANA);
        notifier.take_in(snap(session, session_value(true))).await;
        tokio::time::sleep(LEFT_OVER_DELAY * 4).await;
        assert_eq!(
            recorder.closed.lock().unwrap().last(),
            Some(&Close::LeftOver {
                account: ANA.into(),
                unread: vec!["!a".into()],
                before: notifier.began,
            })
        );

        // Signed in anew before the counts settled: nothing of the old
        // session's cleanup applies.
        let other = Notifier::new(recorder.clone(), Trigger::Native, None);
        let id = other.state.lock().unwrap().subscribe(Sub::Accounts);
        other.take_in(snap(id, json!([account(BO, "ready")]))).await;
        let session = sub_of(&other, "session", BO);
        other.take_in(snap(session, session_value(true))).await;
        other
            .take_in(diff(
                id,
                vec![json!({"op": "upsert", "value": account_in(BO, "ready", "slot2", "second")})],
            ))
            .await;
        let before = recorder.closed.lock().unwrap().len();
        tokio::time::sleep(LEFT_OVER_DELAY * 4).await;
        let closed = recorder.closed.lock().unwrap();
        assert!(
            !closed[before..]
                .iter()
                .any(|close| matches!(close, Close::LeftOver { .. })),
            "{closed:?}"
        );
    });
}

#[test]
fn old_invitations_are_not_news_on_android() {
    let recorder = Arc::new(Recorder::default());
    let notifier = Notifier::new(recorder.clone(), Trigger::Native, None);
    tauri::async_runtime::block_on(async {
        let id = notifier.state.lock().unwrap().subscribe(Sub::Accounts);
        notifier
            .take_in(snap(id, json!([account(ANA, "ready")])))
            .await;
        let rooms = sub_of(&notifier, "rooms", ANA);
        // An empty cached list, then the first sync brings an old invitation.
        notifier.take_in(snap(rooms, json!([]))).await;
        notifier
            .take_in(diff(
                rooms,
                vec![json!({"op": "upsert", "value": invite("!old", "Old")})],
            ))
            .await;
        let session = sub_of(&notifier, "session", ANA);
        notifier.take_in(snap(session, session_value(true))).await;
        assert!(recorder.shown.lock().unwrap().is_empty());

        // One that comes while notifications are off is not news when they
        // are on again.
        notifier.set_enabled(false).await;
        notifier
            .take_in(diff(
                rooms,
                vec![json!({"op": "upsert", "value": invite("!while-off", "Quiet")})],
            ))
            .await;
        notifier.set_enabled(true).await;
        notifier
            .take_in(diff(
                rooms,
                vec![json!({"op": "upsert", "value": room("!a", "Alpha", 1)})],
            ))
            .await;
        assert!(recorder.shown.lock().unwrap().is_empty());

        // A new one is.
        notifier
            .take_in(diff(
                rooms,
                vec![json!({"op": "upsert", "value": invite("!new", "New")})],
            ))
            .await;
        assert_eq!(recorder.shown.lock().unwrap().len(), 1);
    });
}

#[test]
fn an_invite_request_can_arrive_before_the_rooms_update() {
    tauri::async_runtime::block_on(async {
        let announced = tokio::sync::Notify::new();
        let known = Mutex::new(AccountKnown::default());
        let lookup = || {
            let new = known.lock().unwrap().new_invites();
            (!new.is_empty()).then_some(new)
        };
        let waiting = wait_for_announcement(&announced, lookup);
        tokio::pin!(waiting);
        assert!(futures_poll(&mut waiting).is_pending());
        known.lock().unwrap().rooms.insert(
            "!invite".into(),
            RoomKnown {
                invited: true,
                ..RoomKnown::default()
            },
        );
        announced.notify_waiters();
        assert_eq!(waiting.await, Some(vec!["!invite".to_owned()]));
    });
}

fn futures_poll<F: Future + Unpin>(future: &mut F) -> std::task::Poll<F::Output> {
    let waker = std::task::Waker::noop();
    let mut context = std::task::Context::from_waker(waker);
    Pin::new(future).poll(&mut context)
}

#[test]
fn a_sealed_event_is_replaced_once_its_text_is_known() {
    let mut state = state_with(vec![room("!dm", "Bo", 1)]);
    let mut sealed = notification("!dm", "$s");
    sealed.event_type = SEALED.into();
    sealed.content = json!({});
    let Decision::Show(Shown::Message { replaces, .. }) = decide(&state, ANA, &sealed, false, 1)
    else {
        panic!("not shown");
    };
    assert!(!replaces);
    state.ledger.record(&slot(ANA), "$s", 1, true);
    // The same sealed value again: nothing new.
    assert_eq!(decide(&state, ANA, &sealed, false, 1), Decision::Skip);
    // Decrypted: shown in its place.
    let Decision::Show(Shown::Message { replaces, .. }) =
        decide(&state, ANA, &notification("!dm", "$s"), false, 1)
    else {
        panic!("not replaced");
    };
    assert!(replaces);
    // Once replaced, it is done.
    state.ledger.record(&slot(ANA), "$s", 2, false);
    assert_eq!(
        decide(&state, ANA, &notification("!dm", "$s"), false, 1),
        Decision::Skip
    );
}

#[test]
fn a_room_read_elsewhere_closes_its_notification_and_a_clear_spares_rooms_told_since() {
    let recorder = Arc::new(Recorder::default());
    let notifier = Notifier::new(recorder.clone(), Trigger::Native, None);
    tauri::async_runtime::block_on(async {
        following(
            &notifier,
            vec![account(ANA, "ready")],
            json!([room_at("!a", "Alpha", 1, Some(700))]),
        )
        .await;
        let read = sub_of(&notifier, "readElsewhere", ANA);
        // The value a subscription starts with.
        notifier.take_in(snap(read, Value::Null)).await;
        // Nothing closed but what accounts no longer signed in left.
        assert!(
            recorder
                .closed
                .lock()
                .unwrap()
                .iter()
                .all(|close| matches!(close, Close::Except { .. }))
        );
        notifier
            .take_in(snap(read, json!({"roomId": "!a", "seq": 1})))
            .await;
        assert_eq!(
            recorder.closed.lock().unwrap().last(),
            Some(&Close::Rooms {
                account: ANA.into(),
                room_ids: vec!["!a".into()]
            })
        );
        // What the backend announces after the read is news, whatever
        // time it carries: it announces only what is unread.
        let notifications = sub_of(&notifier, "notifications", ANA);
        notifier
            .take_in(snap(
                notifications,
                serde_json::to_value(sent_at(notification("!a", "$new"), 600)).unwrap(),
            ))
            .await;
        assert_eq!(recorder.shown.lock().unwrap().len(), 1);
        notifier.take_in(snap(read, json!({"seq": 2}))).await;
        assert_eq!(
            recorder.closed.lock().unwrap().last(),
            Some(&Close::Read {
                account: ANA.into()
            })
        );
        // Everything read but rooms told of since: they stay.
        notifier
            .take_in(snap(read, json!({"unreadRooms": ["!b"], "seq": 3})))
            .await;
        assert_eq!(
            recorder.closed.lock().unwrap().last(),
            Some(&Close::LeftOver {
                account: ANA.into(),
                unread: vec!["!b".into()],
                before: u64::MAX,
            })
        );
    });
}

#[test]
fn a_count_only_clear_does_not_hide_a_new_announcement_from_a_slow_clock() {
    let recorder = Arc::new(Recorder::default());
    let notifier = Notifier::new(recorder.clone(), Trigger::Native, None);
    tauri::async_runtime::block_on(async {
        let now = now_ms();
        following(
            &notifier,
            vec![account(ANA, "ready")],
            json!([room_at("!a", "Alpha", 1, Some(now + 300_000))]),
        )
        .await;
        let read = sub_of(&notifier, "readElsewhere", ANA);
        notifier.take_in(snap(read, json!({"seq": 1}))).await;
        assert_eq!(
            recorder.closed.lock().unwrap().last(),
            Some(&Close::Read {
                account: ANA.into()
            })
        );
        let notifications = sub_of(&notifier, "notifications", ANA);
        notifier
            .take_in(snap(
                notifications,
                serde_json::to_value(sent_at(notification("!a", "$new"), now - 300_000)).unwrap(),
            ))
            .await;
        assert_eq!(recorder.shown.lock().unwrap().len(), 1);
    });
}

#[test]
fn a_sealed_event_shown_is_remembered_as_sealed_and_replaced_once() {
    let recorder = Arc::new(Recorder::default());
    let notifier = Notifier::new(recorder.clone(), Trigger::Native, None);
    tauri::async_runtime::block_on(async {
        following(&notifier, vec![account(ANA, "ready")], json!([])).await;
        let notifications = sub_of(&notifier, "notifications", ANA);
        let mut sealed = notification("!a", "$s");
        sealed.event_type = SEALED.into();
        for value in [sealed, notification("!a", "$s"), notification("!a", "$s")] {
            notifier
                .take_in(snap(notifications, serde_json::to_value(&value).unwrap()))
                .await;
        }
        let shown = recorder.shown.lock().unwrap().clone();
        assert_eq!(shown.len(), 2);
        assert!(matches!(shown[1], Shown::Message { replaces: true, .. }));
        let state = notifier.state.lock().unwrap();
        assert!(!state.ledger.get(&slot(ANA), "$s", now_ms()).unwrap().sealed);
    });
}

#[test]
fn a_count_that_drops_for_a_moment_holds_back_nothing() {
    let mut known = rooms_known(vec![room_at("!a", "Alpha", 1, Some(500))]);
    // The count drops to zero while the message is still unread by the
    // receipt (a homeserver's sample): what shows closes, nothing more.
    let mut blip = room_at("!a", "Alpha", 0, Some(500));
    blip["unread"]["messages"] = json!(1);
    let change = apply_rooms(
        &mut known,
        None,
        vec![json!({"op": "upsert", "value": blip})],
    );
    assert_eq!(change.settled, vec!["!a"]);
    let mut state = State::default();
    known.slot = slot(ANA);
    state.accounts.insert(ANA.into(), known);
    // The message the count was about, announced just after: shown.
    let event = sent_at(notification("!a", "$1"), 500);
    assert!(matches!(
        decide(&state, ANA, &event, false, 1),
        Decision::Show(_)
    ));
}

#[test]
fn each_notification_names_its_account_when_several_are_signed_in() {
    let mut state = state_with(vec![room("!a", "Alpha", 1)]);
    let event = notification("!a", "$1");
    let label = |state: &State| match decide(state, ANA, &event, false, 1) {
        Decision::Show(Shown::Message { account_label, .. }) => account_label,
        other => panic!("{other:?}"),
    };
    // One account: nothing.
    assert_eq!(label(&state), None);
    state.accounts.insert(
        BO.into(),
        AccountKnown {
            name: "Bo Park".into(),
            ..AccountKnown::default()
        },
    );
    assert_eq!(label(&state).as_deref(), Some("Ana Lima"));
    // Two that share a display name are told apart by their Matrix ID.
    state.accounts.get_mut(BO).unwrap().name = "Ana Lima".into();
    assert_eq!(label(&state).as_deref(), Some(ANA));
}

/// The acknowledgments a notifier sent: event IDs and `readElsewhere` seqs.
fn acked(notifier: &Notifier) -> (Vec<String>, Vec<u64>) {
    let mut events = Vec::new();
    let mut reads = Vec::new();
    for up in notifier.sent.lock().unwrap().iter() {
        if let Up::Req { method, params, .. } = up
            && method == "notifications.ack"
        {
            events.extend(
                params["eventIds"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|id| id.as_str().unwrap().to_owned()),
            );
            reads.extend(
                params["readElsewhere"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|s| s.as_u64().unwrap()),
            );
        }
    }
    (events, reads)
}

#[test]
fn on_android_what_the_notifier_settled_is_acknowledged() {
    let recorder = Arc::new(Recorder::default());
    let notifier = Notifier::new(recorder.clone(), Trigger::Native, None);
    tauri::async_runtime::block_on(async {
        following(
            &notifier,
            vec![account(ANA, "ready")],
            json!([room("!a", "Alpha", 1)]),
        )
        .await;
        // The notifier asks to acknowledge what it takes.
        let subscribed = notifier.sent.lock().unwrap().iter().any(|up| {
            matches!(up, Up::Sub { stream, params, .. }
                if stream == "notifications" && params["acknowledges"] == json!(true))
        });
        assert!(subscribed);
        let notifications = sub_of(&notifier, "notifications", ANA);
        let told = |id: &str| serde_json::to_value(notification("!a", id)).unwrap();
        // Shown, then told again: both acknowledged, shown once.
        notifier.take_in(snap(notifications, told("$1"))).await;
        notifier.take_in(snap(notifications, told("$1"))).await;
        // Nothing to show while switched off: acknowledged all the same.
        notifier.set_enabled(false).await;
        notifier.take_in(snap(notifications, told("$2"))).await;
        assert_eq!(recorder.shown.lock().unwrap().len(), 1);
        let read = sub_of(&notifier, "readElsewhere", ANA);
        notifier
            .take_in(snap(
                read,
                json!({"roomId": "!a", "eventId": "$1", "seq": 7}),
            ))
            .await;
        assert_eq!(
            recorder.closed.lock().unwrap().last(),
            Some(&Close::Event {
                account: ANA.into(),
                room_id: "!a".into(),
                event_id: "$1".into()
            })
        );
        assert_eq!(
            acked(&notifier),
            (
                vec!["$1".to_owned(), "$1".to_owned(), "$2".to_owned()],
                vec![7]
            )
        );
    });
}

#[test]
fn a_post_android_refused_is_neither_recorded_nor_acknowledged() {
    struct Refusing;
    impl Output for Refusing {
        fn show<'a>(&'a self, _: &'a Shown, _: Settings) -> BoxFuture<'a, Result<(), String>> {
            Box::pin(async { Err("no permission".to_owned()) })
        }
        fn close<'a>(&'a self, _: &'a Close) -> BoxFuture<'a, Result<(), String>> {
            Box::pin(async { Ok(()) })
        }
    }
    let notifier = Notifier::new(Arc::new(Refusing), Trigger::Native, None);
    tauri::async_runtime::block_on(async {
        following(&notifier, vec![account(ANA, "ready")], json!([])).await;
        let notifications = sub_of(&notifier, "notifications", ANA);
        notifier
            .take_in(snap(
                notifications,
                serde_json::to_value(notification("!a", "$1")).unwrap(),
            ))
            .await;
    });
    assert!(acked(&notifier).0.is_empty());
    assert!(
        notifier
            .state
            .lock()
            .unwrap()
            .ledger
            .get(&slot(ANA), "$1", now_ms())
            .is_none()
    );
}

#[test]
fn the_linux_app_neither_asks_to_acknowledge_nor_acknowledges() {
    let notifier = Notifier::new(Arc::new(Recorder::default()), Trigger::Page, None);
    tauri::async_runtime::block_on(async {
        notifier.set_enabled(true).await;
        following(
            &notifier,
            vec![account(ANA, "ready")],
            json!([room("!a", "Alpha", 1)]),
        )
        .await;
        let notifications = sub_of(&notifier, "notifications", ANA);
        notifier
            .take_in(snap(
                notifications,
                serde_json::to_value(notification("!a", "$1")).unwrap(),
            ))
            .await;
        notifier.show_event(ANA, "!a", "$1").await.unwrap();
    });
    assert!(notifier.sent.lock().unwrap().iter().all(|up| match up {
        Up::Sub { params, .. } => params.is_null(),
        Up::Req { .. } => false,
        _ => true,
    }));
}

#[test]
fn a_read_elsewhere_the_system_still_shows_is_not_acknowledged() {
    let recorder = Arc::new(Recorder::default());
    let notifier = Notifier::new(recorder.clone(), Trigger::Native, None);
    tauri::async_runtime::block_on(async {
        following(
            &notifier,
            vec![account(ANA, "ready")],
            json!([room("!a", "Alpha", 1)]),
        )
        .await;
        let read = sub_of(&notifier, "readElsewhere", ANA);
        recorder
            .closes_fail
            .store(true, std::sync::atomic::Ordering::SeqCst);
        notifier
            .take_in(snap(read, json!({"roomId": "!a", "seq": 3})))
            .await;
        // Not applied: the push of the read is handed over again.
        assert!(acked(&notifier).1.is_empty());
        recorder
            .closes_fail
            .store(false, std::sync::atomic::Ordering::SeqCst);
        notifier
            .take_in(snap(read, json!({"roomId": "!a", "seq": 4})))
            .await;
        assert_eq!(acked(&notifier).1, vec![4]);
    });
}

/// What a push of a count takes down was decided before a message told
/// since: the message's notification stays, whichever the notifier hears
/// of first.
#[test]
fn a_read_elsewhere_leaves_what_was_told_after_it_was_decided() {
    let recorder = Arc::new(Recorder::default());
    let notifier = Notifier::new(recorder.clone(), Trigger::Native, None);
    tauri::async_runtime::block_on(async {
        following(
            &notifier,
            vec![account(ANA, "ready")],
            json!([room("!a", "Alpha", 1), room("!b", "Beta", 1)]),
        )
        .await;
        let read = sub_of(&notifier, "readElsewhere", ANA);
        let notifications = sub_of(&notifier, "notifications", ANA);
        for told in [numbered("!a", "$1", 10), numbered("!b", "$2", 11)] {
            notifier
                .take_in(snap(notifications, serde_json::to_value(told).unwrap()))
                .await;
        }
        let closed = || recorder.closed.lock().unwrap().clone();
        // The account had nothing unread at 10; room B's message came since.
        notifier
            .take_in(snap(read, json!({"through": 10, "seq": 1})))
            .await;
        assert_eq!(
            closed().last(),
            Some(&Close::LeftOver {
                account: ANA.into(),
                unread: vec!["!b".into()],
                before: u64::MAX,
            })
        );
        assert_eq!(acked(&notifier).1, vec![1]);
        // Room B read as of 10: not closed, nor acknowledged, so that the
        // backend looks again.
        let before = closed();
        notifier
            .take_in(snap(read, json!({"roomId": "!b", "through": 10, "seq": 2})))
            .await;
        assert_eq!(closed(), before);
        assert_eq!(acked(&notifier).1, vec![1]);
        // It looked again, after the message.
        notifier
            .take_in(snap(read, json!({"roomId": "!b", "through": 11, "seq": 3})))
            .await;
        assert_eq!(
            closed().last(),
            Some(&Close::Rooms {
                account: ANA.into(),
                room_ids: vec!["!b".into()]
            })
        );
        assert_eq!(acked(&notifier).1, vec![1, 3]);
    });
}

/// The desktop app's notifier with notifications on, following ANA in two
/// rooms.
async fn desktop(recorder: &Arc<Recorder>) -> Arc<Notifier> {
    let notifier = Notifier::new(recorder.clone(), Trigger::Page, None);
    notifier.set_enabled(true).await;
    following(
        &notifier,
        vec![account(ANA, "ready")],
        json!([room("!a", "Alpha", 1), room("!b", "Beta", 1)]),
    )
    .await;
    notifier
}

async fn announce(notifier: &Arc<Notifier>, notification: &Notification) {
    let sub = sub_of(notifier, "notifications", ANA);
    let value = serde_json::to_value(notification).unwrap();
    notifier.take_in(snap(sub, value)).await;
}

async fn take_back(notifier: &Arc<Notifier>, room_id: &str, event_id: &str) {
    let sub = sub_of(notifier, "readElsewhere", ANA);
    let value = json!({"roomId": room_id, "eventId": event_id, "seq": 1});
    notifier.take_in(snap(sub, value)).await;
}

/// Waits for what the notifier does by itself.
async fn by_itself() {
    tokio::time::sleep(Duration::from_millis(100)).await;
}

/// What was shown, as the text and whether it replaces what shows.
fn texts(recorder: &Recorder) -> Vec<(String, bool)> {
    let shown = recorder.shown.lock().unwrap();
    shown
        .iter()
        .filter_map(|shown| match shown {
            Shown::Message {
                notification,
                replaces,
                ..
            } => Some((notification.text.clone(), *replaces)),
            _ => None,
        })
        .collect()
}

#[test]
fn in_the_desktop_app_a_message_shown_sealed_gets_its_text_once_it_can_be_read() {
    let recorder = Arc::new(Recorder::default());
    tauri::async_runtime::block_on(async {
        let notifier = desktop(&recorder).await;
        announce(&notifier, &sealed("!a", "$1")).await;
        notifier.show_event(ANA, "!a", "$1").await.unwrap();
        assert_eq!(texts(&recorder), [("Encrypted message".to_owned(), false)]);
        announce(&notifier, &notification("!a", "$1")).await;
        by_itself().await;
        let both = [
            ("Encrypted message".to_owned(), false),
            ("Lunch?".to_owned(), true),
        ];
        assert_eq!(texts(&recorder), both);
        // Once, and only for what was shown.
        announce(&notifier, &notification("!a", "$1")).await;
        announce(&notifier, &sealed("!b", "$2")).await;
        announce(&notifier, &notification("!b", "$2")).await;
        by_itself().await;
        assert_eq!(texts(&recorder), both);
        // Asked for after the key came: with its text at once.
        notifier.show_event(ANA, "!b", "$2").await.unwrap();
        assert_eq!(texts(&recorder).last(), Some(&("Lunch?".to_owned(), false)));
    });
}

#[test]
fn in_the_desktop_app_a_key_that_comes_while_the_notification_is_put_up_is_not_missed() {
    let gate = Arc::new(tokio::sync::Semaphore::new(0));
    let recorder = Arc::new(Recorder {
        gate: Some(gate.clone()),
        ..Recorder::default()
    });
    tauri::async_runtime::block_on(async {
        let notifier = desktop(&recorder).await;
        announce(&notifier, &sealed("!a", "$1")).await;
        let showing = {
            let notifier = notifier.clone();
            tauri::async_runtime::spawn(async move { notifier.show_event(ANA, "!a", "$1").await })
        };
        while recorder.shown.lock().unwrap().is_empty() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        announce(&notifier, &notification("!a", "$1")).await;
        gate.add_permits(2);
        showing.await.unwrap().unwrap();
        by_itself().await;
        assert_eq!(texts(&recorder).last(), Some(&("Lunch?".to_owned(), true)));
    });
}

#[test]
fn in_the_desktop_app_a_message_read_left_or_deleted_meanwhile_gets_no_text() {
    let recorder = Arc::new(Recorder::default());
    tauri::async_runtime::block_on(async {
        let notifier = desktop(&recorder).await;
        for (room_id, event_id) in [("!a", "$1"), ("!b", "$2")] {
            announce(&notifier, &sealed(room_id, event_id)).await;
            notifier.show_event(ANA, room_id, event_id).await.unwrap();
        }
        // Deleted.
        take_back(&notifier, "!a", "$1").await;
        announce(&notifier, &notification("!a", "$1")).await;
        // With the content switched off.
        let off = Settings {
            content: false,
            ..notifier.settings()
        };
        notifier.set_settings(off).await;
        announce(&notifier, &notification("!b", "$2")).await;
        by_itself().await;
        assert!(texts(&recorder).iter().all(|(_, replaces)| !replaces));
    });
}

#[test]
fn in_the_desktop_app_a_deleted_message_s_notification_goes_and_never_comes() {
    let recorder = Arc::new(Recorder::default());
    tauri::async_runtime::block_on(async {
        let notifier = desktop(&recorder).await;
        announce(&notifier, &notification("!a", "$1")).await;
        announce(&notifier, &notification("!a", "$2")).await;
        notifier.show_event(ANA, "!a", "$1").await.unwrap();
        take_back(&notifier, "!a", "$1").await;
        assert_eq!(
            recorder.closed.lock().unwrap().as_slice(),
            [Close::Event {
                account: ANA.into(),
                room_id: "!a".into(),
                event_id: "$1".into(),
            }]
        );
        // Asked for after the deletion, or announced after it.
        assert!(notifier.show_event(ANA, "!a", "$1").await.is_err());
        take_back(&notifier, "!b", "$3").await;
        announce(&notifier, &notification("!b", "$3")).await;
        assert!(notifier.show_event(ANA, "!b", "$3").await.is_err());
        // The others are not touched.
        notifier.show_event(ANA, "!a", "$2").await.unwrap();
        assert_eq!(recorder.shown.lock().unwrap().len(), 2);
    });
}

#[test]
fn in_the_desktop_app_too_turning_message_content_off_takes_the_text_out() {
    let recorder = Arc::new(Recorder::default());
    tauri::async_runtime::block_on(async {
        let notifier = desktop(&recorder).await;
        let off = Settings {
            content: false,
            ..notifier.settings()
        };
        notifier.set_settings(off).await;
    });
    let hidden = &recorder.texts_hidden;
    assert_eq!(hidden.load(std::sync::atomic::Ordering::SeqCst), 1);
}

#[test]
fn turning_message_content_off_takes_the_text_out_of_what_shows() {
    let recorder = Arc::new(Recorder::default());
    let notifier = Notifier::new(recorder.clone(), Trigger::Native, None);
    let hidden = || {
        recorder
            .texts_hidden
            .load(std::sync::atomic::Ordering::SeqCst)
    };
    tauri::async_runtime::block_on(async {
        let on = Settings::default();
        notifier.set_settings(on).await;
        assert_eq!(hidden(), 0);
        let off = Settings {
            content: false,
            ..on
        };
        notifier.set_settings(off).await;
        assert_eq!(hidden(), 1);
        // Already off, or the sound switch alone: nothing more to take out.
        notifier
            .set_settings(Settings {
                sound: false,
                ..off
            })
            .await;
        notifier.set_settings(on).await;
        assert_eq!(hidden(), 1);
    });
}

#[test]
fn an_account_that_stays_quiet_shows_nothing_and_what_it_showed_goes() {
    let recorder = Arc::new(Recorder::default());
    tauri::async_runtime::block_on(async {
        let notifier = desktop(&recorder).await;
        announce(&notifier, &notification("!a", "$1")).await;
        notifier.show_event(ANA, "!a", "$1").await.unwrap();
        // Another account's choice closes only what that one may have left.
        let closed = |accounts: &[&str]| -> Vec<Close> {
            let account = |one: &&str| Close::Account {
                account: (*one).into(),
            };
            accounts.iter().map(account).collect()
        };
        notifier.set_quiet(vec![BO.into()]).await;
        assert_eq!(*recorder.closed.lock().unwrap(), closed(&[BO]));
        notifier.set_quiet(vec![ANA.into(), BO.into()]).await;
        assert_eq!(*recorder.closed.lock().unwrap(), closed(&[BO, ANA]));
        announce(&notifier, &notification("!a", "$2")).await;
        assert!(notifier.show_event(ANA, "!a", "$2").await.is_err());
        // Said again it closes nothing more.
        notifier.set_quiet(vec![ANA.into(), BO.into()]).await;
        assert_eq!(recorder.closed.lock().unwrap().len(), 2);
        notifier.set_quiet(Vec::new()).await;
        announce(&notifier, &notification("!a", "$3")).await;
        notifier.show_event(ANA, "!a", "$3").await.unwrap();
        assert_eq!(recorder.shown.lock().unwrap().len(), 2);
    });
}

#[test]
fn a_quiet_account_s_event_is_skipped_where_the_notifier_decides() {
    let mut state = state_with(vec![room("!a", "Alpha", 1)]);
    let event = notification("!a", "$1");
    let decided = |state: &State| decide(state, ANA, &event, false, 1);
    assert!(matches!(decided(&state), Decision::Show(_)));
    state.quiet.insert(ANA.into());
    assert_eq!(decided(&state), Decision::Skip);
}

#[test]
fn the_accounts_that_stay_quiet_are_kept_for_the_next_run() {
    let dir = temp_dir("quiet-accounts");
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join(SETTINGS_FILE);
    let new = || {
        Notifier::new(
            Arc::new(Recorder::default()),
            Trigger::Native,
            Some(dir.clone()),
        )
    };
    let quiet = |notifier: &Notifier| notifier.state.lock().unwrap().quiet.clone();
    // What an earlier version kept names none: every account notifies.
    std::fs::write(&file, br#"{"enabled":true,"sound":false,"content":true}"#).unwrap();
    let notifier = new();
    assert!(quiet(&notifier).is_empty());
    tauri::async_runtime::block_on(notifier.set_quiet(vec![ANA.into()]));
    let next = new();
    assert_eq!(quiet(&next), HashSet::from([ANA.to_owned()]));
    // The switches beside it stay as they were.
    assert_eq!(next.settings(), notifier.settings());
    tauri::async_runtime::block_on(next.set_settings(Settings {
        sound: true,
        ..next.settings()
    }));
    assert_eq!(quiet(&new()), HashSet::from([ANA.to_owned()]));
    std::fs::write(&file, b"{not json").unwrap();
    assert!(quiet(&new()).is_empty());
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn switches_that_cannot_be_read_show_no_message_content() {
    let dir = temp_dir("unreadable-switches");
    let file = dir.join(SETTINGS_FILE);
    let new = || {
        Notifier::new(
            Arc::new(Recorder::default()),
            Trigger::Native,
            Some(dir.clone()),
        )
    };
    // None kept yet, or not readable: no content, the rest as by default.
    assert_eq!(
        new().settings(),
        Settings {
            enabled: true,
            sound: true,
            content: false,
            pictures: true
        }
    );
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(&file, b"{not json").unwrap();
    assert!(!new().settings().content);
    // Nor are pictures fetched: the user may have turned that off.
    assert!(!new().settings().pictures);
    std::fs::write(&file, br#"{"enabled":true,"sound":false}"#).unwrap();
    assert_eq!(
        new().settings(),
        Settings {
            enabled: true,
            sound: false,
            content: false,
            pictures: true
        }
    );
    std::fs::write(&file, br#"{"enabled":true,"sound":true,"content":true}"#).unwrap();
    let notifier = new();
    assert!(notifier.settings().content);
    // Content off, and the switches cannot be written: the next run must
    // not find content on.
    let part = dir.join(format!("{SETTINGS_FILE}.part"));
    std::fs::create_dir_all(part.join("blocked")).unwrap();
    tauri::async_runtime::block_on(notifier.set_settings(Settings {
        content: false,
        ..notifier.settings()
    }));
    assert!(!new().settings().content);
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn pictures_stay_off_for_a_run_without_the_page() {
    let dir = temp_dir("no-pictures");
    let new = || {
        Notifier::new(
            Arc::new(Recorder::default()),
            Trigger::Native,
            Some(dir.clone()),
        )
    };
    // What the page hands over, and one of an earlier version.
    let off = json!({"enabled": true, "sound": true, "content": true, "pictures": false});
    let earlier = json!({"enabled": true, "sound": true, "content": true});
    let set = |switches: Value| {
        tauri::async_runtime::block_on(
            new().set_settings(serde_json::from_value(switches).unwrap()),
        );
        new().settings().pictures
    };
    assert!(!set(off));
    assert!(set(earlier));
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn what_an_account_removed_while_the_app_did_not_run_showed_goes() {
    let recorder = Arc::new(Recorder::default());
    let notifier = Notifier::new(recorder.clone(), Trigger::Native, None);
    let mut leaving = account(BO, "ready");
    leaving["cleaning"] = json!({"removing": true, "running": true});
    tauri::async_runtime::block_on(async {
        let id = notifier.state.lock().unwrap().subscribe(Sub::Accounts);
        notifier
            .take_in(snap(id, json!([account(ANA, "restoring"), leaving])))
            .await;
    });
    let closed = recorder.closed.lock().unwrap();
    assert!(closed.contains(&Close::Except {
        accounts: vec![ANA.to_owned()]
    }));
    let except = Close::Except {
        accounts: vec![ANA.to_owned()],
    };
    assert!(!except.matches(&Key::Invites {
        account: ANA.into()
    }));
    assert!(except.matches(&Key::Room {
        account: "@gone:example.org".into(),
        room_id: "!a".into()
    }));
}

#[test]
fn the_linux_app_closes_nothing_for_accounts_it_does_not_know() {
    let recorder = Arc::new(Recorder::default());
    let notifier = Notifier::new(recorder.clone(), Trigger::Page, None);
    tauri::async_runtime::block_on(async {
        let id = notifier.state.lock().unwrap().subscribe(Sub::Accounts);
        notifier
            .take_in(snap(id, json!([account(ANA, "ready")])))
            .await;
    });
    assert!(recorder.closed.lock().unwrap().is_empty());
}

#[test]
fn with_message_content_off_what_an_earlier_run_left_loses_its_text_at_start() {
    let dir = temp_dir("content-off-at-start");
    ledger::write_private(
        &dir.join(SETTINGS_FILE),
        br#"{"enabled":true,"sound":true,"content":false}"#,
    )
    .unwrap();
    let recorder = Arc::new(Recorder::default());
    let notifier = Notifier::new(recorder.clone(), Trigger::Native, Some(dir.clone()));
    let hidden = || {
        recorder
            .texts_hidden
            .load(std::sync::atomic::Ordering::SeqCst)
    };
    tauri::async_runtime::block_on(async {
        // Content was turned off, and the run stopped before it took the
        // text out of what showed.
        notifier.start(Box::new(|_| Box::pin(async { Err("not yet".to_owned()) })));
        for _ in 0..100 {
            if hidden() > 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    });
    assert_eq!(hidden(), 1);
    assert!(recorder.closed.lock().unwrap().is_empty());
    let _ = std::fs::remove_dir_all(dir);
}

#[cfg(unix)]
#[test]
fn switches_that_could_not_be_kept_are_kept_before_the_next_notification() {
    use std::os::unix::fs::PermissionsExt;
    let dir = temp_dir("switches-retried");
    let file = dir.join(SETTINGS_FILE);
    ledger::write_private(&file, br#"{"enabled":true,"sound":true,"content":true}"#).unwrap();
    let recorder = Arc::new(Recorder::default());
    let notifier = Notifier::new(recorder.clone(), Trigger::Native, Some(dir.clone()));
    let set_mode =
        |mode| std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(mode)).unwrap();
    tauri::async_runtime::block_on(async {
        following(
            &notifier,
            vec![account(ANA, "ready")],
            json!([room("!a", "Alpha", 1)]),
        )
        .await;
        // The folder takes no writes: neither the new switches nor the
        // removal of the old ones.
        set_mode(0o500);
        notifier
            .set_settings(Settings {
                content: false,
                ..Settings::default()
            })
            .await;
        set_mode(0o700);
        let unsaved = Notifier::new(
            Arc::new(Recorder::default()),
            Trigger::Native,
            Some(dir.clone()),
        );
        // Running as a user the folder's rights bind (not root).
        if unsaved.settings().content {
            let notifications = sub_of(&notifier, "notifications", ANA);
            notifier
                .take_in(snap(
                    notifications,
                    serde_json::to_value(notification("!a", "$1")).unwrap(),
                ))
                .await;
        }
    });
    set_mode(0o700);
    let next = Notifier::new(
        Arc::new(Recorder::default()),
        Trigger::Native,
        Some(dir.clone()),
    );
    assert!(
        !next.settings().content,
        "the next run shows message content"
    );
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn a_text_removal_android_did_not_take_at_start_is_asked_again() {
    use std::sync::atomic::Ordering;
    let dir = temp_dir("scrub-retried");
    ledger::write_private(
        &dir.join(SETTINGS_FILE),
        br#"{"enabled":true,"sound":true,"content":false}"#,
    )
    .unwrap();
    let recorder = Arc::new(Recorder::default());
    recorder.hides_refused.store(2, Ordering::SeqCst);
    let notifier = Notifier::new(recorder.clone(), Trigger::Native, Some(dir.clone()));
    tauri::async_runtime::block_on(async {
        notifier.start(Box::new(|_| Box::pin(async { Err("not yet".to_owned()) })));
        for _ in 0..200 {
            if recorder.texts_hidden.load(Ordering::SeqCst) >= 3 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        // Taken at the third try, then nothing more is asked.
        assert_eq!(recorder.texts_hidden.load(Ordering::SeqCst), 3);
        tokio::time::sleep(OWED_RETRY * 4).await;
    });
    assert_eq!(recorder.texts_hidden.load(Ordering::SeqCst), 3);
    assert!(!notifier.owed.lock().unwrap().scrub);
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn a_close_of_signed_out_accounts_android_did_not_take_is_asked_again() {
    use std::sync::atomic::Ordering;
    let recorder = Arc::new(Recorder::default());
    let notifier = Notifier::new(recorder.clone(), Trigger::Native, None);
    let excepts = || {
        recorder
            .closed
            .lock()
            .unwrap()
            .iter()
            .filter(|close| matches!(close, Close::Except { .. }))
            .count()
    };
    tauri::async_runtime::block_on(async {
        notifier.start(Box::new(|_| Box::pin(async { Err("not yet".to_owned()) })));
        recorder.closes_fail.store(true, Ordering::SeqCst);
        let id = notifier.state.lock().unwrap().subscribe(Sub::Accounts);
        notifier
            .take_in(snap(id, json!([account(ANA, "ready")])))
            .await;
        assert_eq!(excepts(), 1);
        // Owed: asked again, and again, until Android takes it.
        for _ in 0..200 {
            if excepts() >= 2 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        recorder.closes_fail.store(false, Ordering::SeqCst);
        for _ in 0..200 {
            if notifier.owed.lock().unwrap().except.is_none() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    });
    assert!(excepts() >= 3);
    assert!(notifier.owed.lock().unwrap().except.is_none());
    // An account followed meanwhile is spared by a close still owed.
    let mut owed = Owed {
        scrub: false,
        except: Some(vec![ANA.to_owned()]),
    };
    *notifier.owed.lock().unwrap() = std::mem::take(&mut owed);
    notifier.follow(
        BO,
        AccountSeen {
            slot: slot(BO),
            sign_in: Some("s".into()),
            name: "Bo".into(),
            ready: true,
            leaving: false,
        },
    );
    assert_eq!(
        notifier.owed.lock().unwrap().except.as_deref(),
        Some([ANA.to_owned(), BO.to_owned()].as_slice())
    );
}

#[cfg(unix)]
#[test]
fn switches_are_written_in_place_when_the_folder_takes_no_new_file() {
    use std::os::unix::fs::PermissionsExt;
    let dir = temp_dir("switches-in-place");
    let file = dir.join(SETTINGS_FILE);
    ledger::write_private(&file, br#"{"enabled":true,"sound":true,"content":true}"#).unwrap();
    let notifier = Notifier::new(
        Arc::new(Recorder::default()),
        Trigger::Native,
        Some(dir.clone()),
    );
    let set_mode =
        |mode| std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(mode)).unwrap();
    set_mode(0o500);
    tauri::async_runtime::block_on(notifier.set_settings(Settings {
        content: false,
        ..Settings::default()
    }));
    // Read while the folder still takes nothing: the next run knows.
    let next = Notifier::new(
        Arc::new(Recorder::default()),
        Trigger::Native,
        Some(dir.clone()),
    );
    set_mode(0o700);
    assert!(
        !next.settings().content,
        "the next run shows message content"
    );
    assert!(notifier.settings_kept());
    let _ = std::fs::remove_dir_all(dir);
}

/// An invitation a push told, before the account's first sync of the run,
/// shows as the account's invitations by its room's name, once: the rooms
/// showing it later, or the push again, are no news. It is acknowledged.
#[test]
fn a_pushed_invitation_shows_once_as_the_accounts_invitations() {
    let recorder = Arc::new(Recorder::default());
    let notifier = Notifier::new(recorder.clone(), Trigger::Native, None);
    tauri::async_runtime::block_on(async {
        let id = notifier.state.lock().unwrap().subscribe(Sub::Accounts);
        notifier
            .take_in(snap(id, json!([account(ANA, "ready")])))
            .await;
        let rooms = sub_of(&notifier, "rooms", ANA);
        notifier.take_in(snap(rooms, json!([]))).await;
        let told = sub_of(&notifier, "notifications", ANA);
        let mut invitation = notification("!porch", "$invite");
        invitation.event_type = "m.room.member".into();
        invitation.content = json!({ "membership": "invite" });
        invitation.sound = false;
        invitation.room_name = Some("Porch".into());
        let value = serde_json::to_value(&invitation).unwrap();
        notifier.take_in(snap(told, value.clone())).await;
        {
            let shown = recorder.shown.lock().unwrap();
            assert_eq!(shown.len(), 1, "{shown:?}");
            let Shown::Invites { new, .. } = &shown[0] else {
                panic!("not shown as an invitation: {:?}", shown[0]);
            };
            assert_eq!(new, &["Porch".to_owned()]);
        }
        assert_eq!(acked(&notifier).0, ["$invite"]);
        // The same push again, then the first sync and the rooms with it.
        notifier.take_in(snap(told, value)).await;
        let session = sub_of(&notifier, "session", ANA);
        notifier.take_in(snap(session, session_value(true))).await;
        notifier
            .take_in(diff(
                rooms,
                vec![json!({"op": "upsert", "value": invite("!porch", "Porch")})],
            ))
            .await;
        assert_eq!(recorder.shown.lock().unwrap().len(), 1);
        assert_eq!(acked(&notifier).0, ["$invite", "$invite"]);
    });
}

#[test]
fn the_page_s_switches_are_kept_even_when_they_match_what_the_run_assumed() {
    let dir = temp_dir("switches-first-word");
    let file = dir.join(SETTINGS_FILE);
    let notifier = Notifier::new(
        Arc::new(Recorder::default()),
        Trigger::Native,
        Some(dir.clone()),
    );
    // A fresh install: nothing kept, and this run assumes no message text.
    assert!(!file.exists());
    let assumed = notifier.settings();
    tauri::async_runtime::block_on(notifier.set_settings(assumed));
    // The page said the same: still written, so a later run knows it.
    assert!(file.exists(), "the page's switches were not kept");
    tauri::async_runtime::block_on(notifier.set_settings(Settings {
        content: true,
        ..assumed
    }));
    let next = Notifier::new(
        Arc::new(Recorder::default()),
        Trigger::Native,
        Some(dir.clone()),
    );
    assert!(next.settings().content);
    let _ = std::fs::remove_dir_all(dir);
}

fn verification_value(flow_id: &str, phase: &str, expires_at: Option<u64>) -> Value {
    let mut value = json!({
        "flowId": flow_id,
        "incoming": true,
        "otherUserId": ANA,
        "otherDeviceId": "LAPTOP",
        "otherDeviceName": "Dirac Web",
        "phase": phase,
    });
    if let Some(at) = expires_at {
        value["expiresAt"] = json!(at);
    }
    value
}

/// Says the request of a new sign-in as the output showed it last: its title
/// and text.
fn sign_ins(recorder: &Recorder) -> Vec<(String, String)> {
    recorder
        .shown
        .lock()
        .unwrap()
        .iter()
        .filter_map(|shown| match shown {
            Shown::SignIn { request, .. } => Some((request.title().to_owned(), request.text())),
            _ => None,
        })
        .collect()
}

fn sign_in_closes(recorder: &Recorder) -> usize {
    let closed = recorder.closed.lock().unwrap();
    closed
        .iter()
        .filter(|close| matches!(close, Close::SignIn { .. }))
        .count()
}

#[test]
fn a_new_sign_in_s_request_is_shown_once_and_goes_when_it_is_answered() {
    let recorder = Arc::new(Recorder::default());
    let notifier = Notifier::new(recorder.clone(), Trigger::Native, None);
    tauri::async_runtime::block_on(async {
        following(&notifier, vec![account(ANA, "ready")], json!([])).await;
        let verification = sub_of(&notifier, "verification", ANA);
        let session = sub_of(&notifier, "session", ANA);
        notifier.take_in(snap(verification, Value::Null)).await;
        assert_eq!(sign_in_closes(&recorder), 0);
        let later = now_ms() + 600_000;
        let asked = verification_value("flow-1", "requested", Some(later));
        notifier.take_in(snap(verification, asked.clone())).await;
        // Which of the two is verified is not known yet.
        assert!(sign_ins(&recorder).is_empty());
        let mut verified = session_value(true);
        verified["verified"] = json!(true);
        notifier.take_in(snap(session, verified)).await;
        notifier.take_in(snap(verification, asked.clone())).await;
        assert_eq!(
            sign_ins(&recorder),
            [(
                "New sign-in to verify".to_owned(),
                "Dirac Web signed in to your account. If it is you, verify it.".to_owned()
            )]
        );
        assert!(acked(&notifier).0.contains(&"flow-1".to_owned()));
        // Answered here, or ended by the other side.
        for phase in ["ready", "done"] {
            let value = verification_value("flow-1", phase, Some(later));
            notifier.take_in(snap(verification, value)).await;
        }
        assert_eq!(sign_in_closes(&recorder), 1);
        // Another request is news again; one that ran out is not.
        let another = verification_value("flow-2", "requested", Some(later));
        notifier.take_in(snap(verification, another)).await;
        assert_eq!(sign_ins(&recorder).len(), 2);
        let old = verification_value("flow-3", "requested", Some(now_ms() - 1));
        notifier.take_in(snap(verification, old)).await;
        assert_eq!(sign_ins(&recorder).len(), 2);
        assert_eq!(sign_in_closes(&recorder), 2);
        // Nor is one of another user, in a room, or one this device sent.
        let mut in_room = verification_value("$flow-4", "requested", Some(later));
        in_room["roomId"] = json!("!dm:example.org");
        in_room["otherUserId"] = json!(BO);
        let mut own = verification_value("flow-5", "requested", Some(later));
        own["incoming"] = json!(false);
        // Another user can send one straight to this device too: it is no
        // sign-in to the account, whatever its device is called.
        let mut stranger = verification_value("flow-6", "requested", Some(later));
        stranger["otherUserId"] = json!(BO);
        for value in [in_room, own, stranger] {
            notifier.take_in(snap(verification, value)).await;
        }
        assert_eq!(sign_ins(&recorder).len(), 2);
    });
}

#[test]
fn a_request_in_front_of_the_user_or_with_notifications_off_is_not_notified() {
    for (in_front, focus, enabled, shown) in [
        (true, ANA, true, 0),
        (true, BO, true, 1),
        (false, ANA, true, 1),
        (false, ANA, false, 0),
    ] {
        let recorder = Arc::new(Recorder::default());
        recorder
            .in_front
            .store(in_front, std::sync::atomic::Ordering::SeqCst);
        let notifier = Notifier::new(recorder.clone(), Trigger::Native, None);
        tauri::async_runtime::block_on(async {
            notifier.set_enabled(enabled).await;
            notifier.set_focus(Focus {
                account: Some(focus.into()),
                ..Focus::default()
            });
            following(&notifier, vec![account(ANA, "ready")], json!([])).await;
            let session = sub_of(&notifier, "session", ANA);
            notifier.take_in(snap(session, session_value(true))).await;
            let verification = sub_of(&notifier, "verification", ANA);
            let asked = verification_value("flow", "requested", None);
            notifier.take_in(snap(verification, asked)).await;
            assert_eq!(
                sign_ins(&recorder).len(),
                shown,
                "{in_front} {focus} {enabled}"
            );
            // Taken for good either way: a push of it is done with.
            assert_eq!(acked(&notifier).0, ["flow"]);
        });
    }
}

#[test]
fn a_request_told_before_the_app_stopped_is_not_told_again_and_goes_when_it_ends() {
    let dir = temp_dir("sign-in-again");
    let later = now_ms() + 600_000;
    // The third run is told of the request only once it ended.
    for (run, shown) in [(1, 1), (2, 0), (3, 0)] {
        let recorder = Arc::new(Recorder::default());
        let notifier = Notifier::new(recorder.clone(), Trigger::Native, Some(dir.clone()));
        tauri::async_runtime::block_on(async {
            following(&notifier, vec![account(ANA, "ready")], json!([])).await;
            let session = sub_of(&notifier, "session", ANA);
            notifier.take_in(snap(session, session_value(true))).await;
            let verification = sub_of(&notifier, "verification", ANA);
            // Nothing yet: what the earlier run showed stays.
            notifier.take_in(snap(verification, Value::Null)).await;
            assert_eq!(sign_in_closes(&recorder), 0, "run {run}");
            if run != 3 {
                let asked = verification_value("flow", "requested", Some(later));
                notifier.take_in(snap(verification, asked)).await;
            }
            assert_eq!(sign_ins(&recorder).len(), shown, "run {run}");
            if run != 1 {
                let ended = verification_value("flow", "cancelled", Some(later));
                notifier.take_in(snap(verification, ended)).await;
                assert_eq!(sign_in_closes(&recorder), 1, "run {run}");
            }
        });
    }
}

#[test]
fn in_the_linux_app_a_request_is_shown_when_the_page_asks_and_closed_when_it_runs_out() {
    let recorder = Arc::new(Recorder::default());
    let notifier = Notifier::new(recorder.clone(), Trigger::Page, None);
    tauri::async_runtime::block_on(async {
        notifier.set_enabled(true).await;
        following(&notifier, vec![account(ANA, "ready")], json!([])).await;
        let session = sub_of(&notifier, "session", ANA);
        notifier.take_in(snap(session, session_value(true))).await;
        let verification = sub_of(&notifier, "verification", ANA);
        let asked = verification_value("flow", "requested", Some(now_ms() + 80));
        notifier.take_in(snap(verification, asked)).await;
        assert!(sign_ins(&recorder).is_empty());
        notifier.show_sign_in(ANA).await.unwrap();
        // This device is not verified: the other verifies it.
        assert_eq!(
            sign_ins(&recorder),
            [(
                "Verify this device".to_owned(),
                "Dirac Web asks to verify this device.".to_owned()
            )]
        );
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(sign_in_closes(&recorder), 1);
        assert!(notifier.show_sign_in(ANA).await.is_err());
    });
}

#[test]
fn what_is_read_elsewhere_leaves_a_request_to_answer() {
    let account = || ANA.to_owned();
    let request = Key::SignIn { account: account() };
    assert!(!Close::Read { account: account() }.matches(&request));
    assert!(Close::Read { account: account() }.matches(&Key::Invites { account: account() }));
    assert!(Close::SignIn { account: account() }.matches(&request));
    assert!(Close::Account { account: account() }.matches(&request));
}

#[test]
fn a_room_left_or_an_account_signed_out_is_no_conversation_any_more() {
    let recorder = Arc::new(Recorder::default());
    let notifier = Notifier::new(recorder.clone(), Trigger::Native, None);
    let forgotten = || std::mem::take(&mut *recorder.forgotten.lock().unwrap());
    tauri::async_runtime::block_on(async {
        let accounts = following(
            &notifier,
            vec![account(ANA, "ready"), account(BO, "ready")],
            json!([
                room("!a", "Alpha", 1),
                room("!b", "Beta", 0),
                room("!c", "Gamma", 0),
                invite("!i", "Delta")
            ]),
        )
        .await;
        assert_eq!(forgotten(), vec![]);
        let rooms = sub_of(&notifier, "rooms", ANA);
        let ops = |ops: Value| Down::Diff {
            sub: rooms,
            seq: 1,
            ops: serde_json::from_value(ops).unwrap(),
        };

        // Read, or an invitation turned down: no room was left.
        notifier
            .take_in(ops(json!([
                {"op": "upsert", "value": room("!a", "Alpha", 0)},
                {"op": "remove", "key": "!i"},
            ])))
            .await;
        assert_eq!(forgotten(), vec![]);

        // Left, whether the room goes from the list or stays as left; what
        // shows for it goes too.
        let mut left = room("!b", "Beta", 0);
        left["membership"] = json!("left");
        notifier
            .take_in(ops(json!([
                {"op": "remove", "key": "!a"},
                {"op": "upsert", "value": left},
            ])))
            .await;
        let gone = vec!["!a".to_owned(), "!b".to_owned()];
        assert_eq!(
            forgotten(),
            vec![Forget::Rooms {
                account: ANA.into(),
                room_ids: gone.clone()
            }]
        );
        assert!(recorder.closed.lock().unwrap().contains(&Close::Rooms {
            account: ANA.into(),
            room_ids: gone
        }));

        // Everything read elsewhere: the chats stay.
        let read = sub_of(&notifier, "readElsewhere", ANA);
        notifier.take_in(snap(read, json!({"seq": 1}))).await;
        assert_eq!(forgotten(), vec![]);

        // Signing out, and removed.
        let mut leaving = account(ANA, "ready");
        leaving["cleaning"] = json!({"removing": false, "running": true});
        for (op, who) in [
            (json!({"op": "upsert", "value": leaving}), ANA),
            (json!({"op": "remove", "key": BO}), BO),
        ] {
            notifier
                .take_in(Down::Diff {
                    sub: accounts,
                    seq: 1,
                    ops: vec![serde_json::from_value(op).unwrap()],
                })
                .await;
            assert_eq!(
                forgotten(),
                vec![Forget::Account {
                    account: who.into()
                }]
            );
        }
    });
}

#[test]
fn a_room_left_while_the_app_did_not_run_is_no_conversation_once_it_synced() {
    let recorder = Arc::new(Recorder::default());
    let notifier = Notifier::new(recorder.clone(), Trigger::Native, None);
    tauri::async_runtime::block_on(async {
        following(
            &notifier,
            vec![account(ANA, "ready")],
            json!([room("!a", "Alpha", 0), invite("!i", "Delta")]),
        )
        .await;
        notifier
            .state
            .lock()
            .unwrap()
            .accounts
            .get_mut(ANA)
            .unwrap()
            .loaded = false;
        notifier
            .take_in(snap(sub_of(&notifier, "session", ANA), session_value(true)))
            .await;
        tokio::time::timeout(Duration::from_secs(5), async {
            while recorder.forgotten.lock().unwrap().is_empty() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(
            *recorder.forgotten.lock().unwrap(),
            vec![Forget::Except {
                account: ANA.into(),
                joined: vec!["!a".into()]
            }]
        );
    });
}

#[test]
fn a_call_that_rings_is_shown_when_the_page_asks_and_goes_with_its_ring() {
    let recorder = Arc::new(Recorder::default());
    let notifier = Notifier::new(recorder.clone(), Trigger::Page, None);
    let ring = |generation: u64, notification: &str| RingRef {
        room_id: "!a".into(),
        caller: BO.into(),
        caller_device: "PHONE".into(),
        generation,
        notification: notification.into(),
    };
    let incoming = |ring: &RingRef, left: u64| {
        json!({
            "roomId": ring.room_id,
            "sender": ring.caller,
            "callerDevice": ring.caller_device,
            "generation": ring.generation,
            "notification": ring.notification,
            "expiresTs": now_ms() + left,
        })
    };
    let closes = || {
        let closed = recorder.closed.lock().unwrap();
        let of = |close: &&Close| matches!(close, Close::Call { .. });
        closed.iter().filter(of).count()
    };
    let shown = || recorder.shown.lock().unwrap().len();
    tauri::async_runtime::block_on(async {
        let first = ring(1, "$1");
        following(&notifier, vec![account(ANA, "ready")], json!([])).await;
        notifier.set_enabled(true).await;
        let calls = sub_of(&notifier, "incomingCalls", ANA);
        notifier
            .take_in(snap(calls, json!([incoming(&first, 60_000)])))
            .await;
        assert_eq!(shown(), 0);
        notifier.show_call(ANA, &first, "Bo").await.unwrap();
        assert_eq!(
            recorder.shown.lock().unwrap().last().unwrap().key(),
            Some(Key::Call {
                account: ANA.into(),
                call: call_of(&first),
            })
        );
        // What is read elsewhere does not stop it.
        let key = recorder.shown.lock().unwrap()[0].key().unwrap();
        assert!(
            !Close::Read {
                account: ANA.into()
            }
            .matches(&key)
        );

        // The caller starts again: the new ring takes the place of the old.
        let second = ring(2, "$2");
        notifier
            .take_in(snap(calls, json!([incoming(&second, 60_000)])))
            .await;
        assert_eq!(closes(), 1);
        assert!(notifier.show_call(ANA, &first, "Bo").await.is_err());
        notifier.show_call(ANA, &second, "Bo").await.unwrap();
        // The end of the old one leaves the new one standing.
        notifier.hide_call(ANA, &first).await;
        assert_eq!(closes(), 1);
        // Declined, or over.
        notifier.take_in(snap(calls, json!([]))).await;
        assert_eq!(closes(), 2);

        // Answered here: the page says so before the homeserver does.
        let third = ring(3, "$3");
        notifier
            .take_in(snap(calls, json!([incoming(&third, 60_000)])))
            .await;
        notifier.show_call(ANA, &third, "Bo").await.unwrap();
        notifier.hide_call(ANA, &third).await;
        assert_eq!(closes(), 3);

        // Nobody answers: it goes at its end, whatever the page does.
        let fourth = ring(4, "$4");
        notifier
            .take_in(snap(calls, json!([incoming(&fourth, 80)])))
            .await;
        notifier.show_call(ANA, &fourth, "Bo").await.unwrap();
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(closes(), 4);
        notifier.set_enabled(false).await;
        let shown_before = shown();
        assert!(notifier.show_call(ANA, &fourth, "Bo").await.is_err());
        assert_eq!(shown(), shown_before);
    });
}

#[test]
fn a_call_is_told_while_the_app_is_away_and_shown_by_the_page_in_front() {
    use std::sync::atomic::Ordering::SeqCst;
    let recorder = Arc::new(Recorder::default());
    recorder.in_front.store(true, SeqCst);
    let notifier = Notifier::new(recorder.clone(), Trigger::Native, None);
    let rings = |count: u64| -> Value {
        let ring = |n: u64| {
            json!({
                "roomId": format!("!{n}"),
                "sender": BO,
                "senderName": "Bo B",
                "callerDevice": "PHONE",
                "generation": n,
                "notification": format!("${n}"),
                "expiresTs": now_ms() + 60_000,
            })
        };
        (1..=count).map(ring).collect()
    };
    let titles = || -> Vec<(String, Option<String>, String)> {
        let shown = recorder.shown.lock().unwrap();
        let told = |one: &Shown| match one {
            Shown::Call {
                title,
                account_label,
                ring,
                ..
            } => Some((title.clone(), account_label.clone(), ring.room_id.clone())),
            _ => None,
        };
        shown.iter().filter_map(told).collect()
    };
    let closes = || {
        let closed = recorder.closed.lock().unwrap();
        let of = |close: &&Close| matches!(close, Close::Call { .. });
        closed.iter().filter(of).count()
    };
    let bo = |room: &str| {
        // The two accounts have the same name: the ID tells them apart.
        ("Bo B".to_owned(), Some(ANA.to_owned()), room.to_owned())
    };
    tauri::async_runtime::block_on(async {
        let accounts = vec![account(ANA, "ready"), account(BO, "ready")];
        following(&notifier, accounts, json!([])).await;
        notifier.set_enabled(true).await;
        let calls = sub_of(&notifier, "incomingCalls", ANA);
        notifier.take_in(snap(calls, rings(1))).await;
        assert_eq!(titles(), [], "the page shows it");

        // Dirac leaves the screen while it rings.
        recorder.in_front.store(false, SeqCst);
        notifier.app_moved(false).await;
        assert_eq!(titles(), [bo("!1")]);
        // Told again as it is: once is enough.
        notifier.take_in(snap(calls, rings(1))).await;
        assert_eq!(titles().len(), 1);
        // Another starts meanwhile.
        notifier.take_in(snap(calls, rings(2))).await;
        assert_eq!(titles()[1..], [bo("!2")]);
        assert_eq!(closes(), 0);

        // Back in front, the cards take over, also while Android does not yet
        // count the app as in front.
        assert!(!notifier.app_moved(true).await, "to be asked again");
        assert_eq!(closes(), 2);
        recorder.in_front.store(true, SeqCst);
        assert!(notifier.app_moved(true).await);
        assert_eq!(closes(), 2);

        // Away again, and it ends.
        recorder.in_front.store(false, SeqCst);
        notifier.app_moved(false).await;
        assert_eq!(titles().len(), 4);
        notifier.take_in(snap(calls, json!([]))).await;
        assert_eq!(closes(), 4);

        // With notifications off nothing is told.
        notifier.set_enabled(false).await;
        notifier.take_in(snap(calls, rings(1))).await;
        assert_eq!(titles().len(), 4);
    });
}

#[test]
fn a_name_in_a_sentence_runs_its_own_way_and_ends_where_it_ends() {
    assert_eq!(name_in_words("Ana 🎉"), "Ana 🎉");
    assert_eq!(name_in_words("דוד"), "\u{2068}דוד\u{2069}");
    assert_eq!(
        name_in_words("a\u{2069}\u{202E}b"),
        "\u{2068}a\u{202E}b\u{2069}"
    );
    assert_eq!(
        name_in_words("a\u{2067}b"),
        "\u{2068}a\u{2067}b\u{2069}\u{2069}"
    );
}
