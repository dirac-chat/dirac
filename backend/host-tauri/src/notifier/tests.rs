use serde_json::json;

use super::*;

const ANA: &str = "@ana:example.org";
const BO: &str = "@bo:example.org";

fn room(id: &str, name: &str, notifications: u32) -> Value {
    json!({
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
    })
}

fn invite(id: &str, name: &str) -> Value {
    let mut value = room(id, name, 0);
    value["membership"] = json!("invited");
    value
}

fn account(id: &str, phase: &str) -> Value {
    json!({
        "account": id,
        "slot": "slot",
        "phase": phase,
        "userId": id,
        "displayName": "Ana Lima",
        "order": 0,
        "sync": "running",
        "unread": {"notifications": 0, "mentions": 0},
    })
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
    }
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
fn accounts_follow_their_phase_and_removal() {
    let (ready, removed) = apply_accounts(
        std::iter::empty(),
        Some(json!([account(ANA, "ready"), account(BO, "restoring")])),
        Vec::new(),
    );
    assert_eq!(ready[ANA], Some("Ana Lima".to_owned()));
    assert_eq!(ready[BO], None);
    assert!(removed.is_empty());
    let (ready, removed) = apply_accounts(
        [ANA.to_owned()].into_iter(),
        None,
        vec![json!({"op": "remove", "key": ANA})],
    );
    assert_eq!(ready[ANA], None);
    assert!(removed.contains(ANA));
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
        shown_here: Vec::new(),
    };
    assert!(!left.matches(&a));
}

fn state_with(rooms: Vec<Value>) -> State {
    let mut state = State::default();
    let mut known = rooms_known(rooms);
    known.name = "Ana Lima".into();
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
    }) = decide(&state, ANA, &event, false)
    else {
        panic!("not shown");
    };
    assert_eq!(room_name.as_deref(), Some("Bo"));
    assert!(direct);
    assert_eq!(unread, 3);
    assert_eq!(account_name, "Ana Lima");

    // Shown already, in this run or an earlier one.
    state.ledger.record(ANA, "$1", 1);
    assert_eq!(decide(&state, ANA, &event, false), Decision::Skip);

    // The room in front, while the app is on screen: seen, not shown.
    let event = notification("!a", "$2");
    state.focus = Focus {
        account: Some(ANA.into()),
        room_id: Some("!a".into()),
        inbox: false,
    };
    assert_eq!(decide(&state, ANA, &event, true), Decision::Seen);
    // The same room while the app is away is shown.
    assert!(matches!(
        decide(&state, ANA, &event, false),
        Decision::Show(_)
    ));
    // Another account's room of the same ID is not in front.
    state.focus.account = Some(BO.into());
    assert!(matches!(
        decide(&state, ANA, &event, true),
        Decision::Show(_)
    ));
    // The inbox's notifications show every room's.
    state.focus = Focus {
        account: Some(ANA.into()),
        room_id: None,
        inbox: true,
    };
    assert_eq!(decide(&state, ANA, &event, true), Decision::Seen);

    // Notifications off, or an account not followed: nothing.
    state.focus = Focus::default();
    state.settings.enabled = false;
    assert_eq!(decide(&state, ANA, &event, false), Decision::Skip);
    state.settings.enabled = true;
    assert_eq!(decide(&state, BO, &event, false), Decision::Skip);
}

#[test]
fn an_event_in_a_room_not_known_yet_is_shown_without_a_name() {
    let state = state_with(Vec::new());
    let Decision::Show(Shown::Message {
        room_name, unread, ..
    }) = decide(&state, ANA, &notification("!new", "$1"), false)
    else {
        panic!("not shown");
    };
    assert_eq!(room_name, None);
    assert_eq!(unread, 1);
}

/// An output that writes down what it is asked.
#[derive(Default)]
struct Recorder {
    shown: Mutex<Vec<Shown>>,
    closed: Mutex<Vec<Close>>,
    in_front: std::sync::atomic::AtomicBool,
}

impl Output for Recorder {
    fn show<'a>(&'a self, shown: &'a Shown, _: Settings) -> BoxFuture<'a, Result<(), String>> {
        self.shown.lock().unwrap().push(shown.clone());
        Box::pin(async { Ok(()) })
    }

    fn close<'a>(&'a self, close: &'a Close) -> BoxFuture<'a, ()> {
        self.closed.lock().unwrap().push(close.clone());
        Box::pin(async {})
    }

    fn in_front(&self) -> bool {
        self.in_front.load(std::sync::atomic::Ordering::SeqCst)
    }
}

/// The subscription a notifier made for `stream` of `account`.
fn sub_of(notifier: &Notifier, stream: &str, account: &str) -> u32 {
    let state = notifier.state.lock().unwrap();
    *state
        .subs
        .iter()
        .find(|(_, sub)| match sub {
            Sub::Rooms(a) => stream == "rooms" && a == account,
            Sub::Notifications(a) => stream == "notifications" && a == account,
            Sub::Session(a) => stream == "session" && a == account,
            Sub::Accounts => stream == "accounts",
        })
        .map(|(id, _)| id)
        .unwrap_or_else(|| panic!("no {stream} subscription"))
}

fn snap(sub: u32, data: Value) -> Down {
    Down::Snap { sub, seq: 0, data }
}

fn diff(sub: u32, ops: Vec<Value>) -> Down {
    Down::Diff { sub, seq: 1, ops }
}

fn temp_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("dirac-notifier-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    dir
}

#[test]
fn on_android_the_notifier_follows_every_account_by_itself() {
    let dir = temp_dir("native");
    let recorder = Arc::new(Recorder::default());
    let notifier = Notifier::new(recorder.clone(), Trigger::Native, Some(dir.clone()));
    tauri::async_runtime::block_on(async {
        let accounts = notifier.state.lock().unwrap().subscribe(Sub::Accounts);
        notifier
            .take_in(snap(
                accounts,
                json!([account(ANA, "ready"), account(BO, "ready")]),
            ))
            .await;
        for who in [ANA, BO] {
            let rooms = sub_of(&notifier, "rooms", who);
            notifier
                .take_in(snap(
                    rooms,
                    json!([room("!dm", "Bo", 0), room("!a", "Alpha", 0)]),
                ))
                .await;
            sub_of(&notifier, "session", who);
        }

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

        // A new invitation is shown; one there from the start was not.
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
        assert!(state.ledger.has(ANA, "$1"));
        assert!(
            !state.ledger.has(BO, "$1"),
            "a removed account is forgotten"
        );
        assert!(!state.settings.enabled);
    }
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn in_the_linux_app_only_what_the_page_names_is_shown() {
    let recorder = Arc::new(Recorder::default());
    let notifier = Notifier::new(recorder.clone(), Trigger::Page, None);
    tauri::async_runtime::block_on(async {
        // Off until the page says.
        assert!(!notifier.settings().enabled);
        let accounts = notifier.state.lock().unwrap().subscribe(Sub::Accounts);
        notifier
            .take_in(snap(accounts, json!([account(ANA, "ready")])))
            .await;
        // No session stream: nothing is closed by what an earlier run left.
        assert!(
            !notifier
                .state
                .lock()
                .unwrap()
                .subs
                .values()
                .any(|sub| matches!(sub, Sub::Session(_)))
        );
        let rooms = sub_of(&notifier, "rooms", ANA);
        notifier
            .take_in(snap(rooms, json!([room("!a", "Alpha", 1)])))
            .await;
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
