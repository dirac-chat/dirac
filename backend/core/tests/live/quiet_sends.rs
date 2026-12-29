//! What a message shows while its homeserver refuses it, answers slowly or
//! cannot say whether the room is encrypted: every state from the moment it
//! is queued until it is sent. While Dirac tries again by itself, none of
//! them is `failed`; once it gave up, the message says so and why.

use std::{
    sync::{
        Arc,
        atomic::{AtomicU8, Ordering::SeqCst},
    },
    time::Duration,
};

use super::{
    CancelEditParams, CreateRoomParams, EditParams, Focus, ItemParams, RawRequestParams,
    ReactParams, Ui, Value, Verdict, data_dir, joined_in_list, json, live, live_timeline, login,
    messages, p, send_text_with_txn, start, tokio,
};
use crate::support::{Proxy, Seen};

const PASSES: u8 = 0;
/// Every message is refused, as by a rate limit.
const REFUSES: u8 = 1;
/// Every message is answered after [`SLOW_BY`].
const SLOW: u8 = 2;
/// Every question whether the room is encrypted is refused.
const REFUSES_CHECKS: u8 = 3;
/// Every message is refused for good.
const FORBIDS: u8 = 4;

const SLOW_BY: Duration = Duration::from_secs(30);

/// Every message is failed at.
const BREAKS: u8 = 5;
/// The first message is refused for [`ASKED`].
const ASKS_TO_WAIT: u8 = 6;
/// Every question whether the room is encrypted is refused for longer than an
/// edit is tried for.
const ASKS_FOR_LONG: u8 = 7;

/// Every message arrives, and its answer is lost; no sync gets through.
const LOSES: u8 = 8;
/// No sync gets through, and every message is answered after [`HELD`].
const KEEPS_SYNCS: u8 = 9;

const HELD: Duration = Duration::from_secs(5);
/// The same, with every message answered after [`HELD_LONG`].
const KEEPS_SYNCS_LONG: u8 = 10;

const HELD_LONG: Duration = Duration::from_secs(25);

const ASKED: Duration = Duration::from_secs(25);

struct Opened {
    ui: Ui,
    account: String,
    how: Arc<AtomicU8>,
    /// The path of every message, a try each.
    tries: Arc<std::sync::Mutex<Vec<String>>>,
    /// The path of every redaction.
    redactions: Arc<std::sync::Mutex<Vec<String>>>,
    timeline: u32,
    room_id: String,
    backend: dirac_core::Backend,
    dir: std::path::PathBuf,
}

/// A new room that is not encrypted, open, behind a proxy that does to its
/// messages what `how` says.
async fn opened(name: &str) -> Option<Opened> {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return None;
    };
    let how = Arc::new(AtomicU8::new(PASSES));
    let tries = Arc::new(std::sync::Mutex::new(Vec::new()));
    let redactions = Arc::new(std::sync::Mutex::new(Vec::new()));
    let proxy = Proxy::start(&homeserver, {
        let (how, tries, redactions) = (how.clone(), tries.clone(), redactions.clone());
        move |seen: &Seen<'_>| {
            let send = seen.method == "PUT" && seen.path.contains("/send/");
            if send {
                tries.lock().unwrap().push(seen.path.to_string());
            }
            if seen.method == "PUT" && seen.path.contains("/redact/") {
                redactions.lock().unwrap().push(seen.path.to_string());
            }
            let lost = || {
                let error = json!({ "errcode": "M_UNKNOWN", "error": "Bad gateway" });
                (502, error)
            };
            if seen.path.ends_with("/sync") {
                // One asked for before is lost as well.
                let how = how.clone();
                return Verdict::Edit(Box::new(move |status, body| {
                    if matches!(how.load(SeqCst), LOSES | KEEPS_SYNCS | KEEPS_SYNCS_LONG) {
                        lost()
                    } else {
                        (status, body)
                    }
                }));
            }
            // Of a room this account just made the whole state is asked for.
            let check = seen.method == "GET"
                && (seen.path.contains("/state/m.room.encryption")
                    || seen.path.ends_with("/state"));
            let refusal = || {
                Verdict::Answer(
                    429,
                    json!({ "errcode": "M_LIMIT_EXCEEDED", "error": "Too many requests" }),
                )
            };
            let asks = |wait: Duration| {
                Verdict::Answer(
                    429,
                    json!({
                        "errcode": "M_LIMIT_EXCEEDED",
                        "error": "Too many requests",
                        "retry_after_ms": wait.as_millis() as u64,
                    }),
                )
            };
            match how.load(SeqCst) {
                REFUSES if send => refusal(),
                LOSES if send => Verdict::Edit(Box::new(move |_, _| lost())),
                REFUSES_CHECKS if check => refusal(),
                ASKS_TO_WAIT if send => {
                    how.store(PASSES, SeqCst);
                    asks(ASKED)
                }
                ASKS_FOR_LONG if check => asks(Duration::from_secs(200)),
                SLOW if send => Verdict::Hold(SLOW_BY),
                KEEPS_SYNCS if send => Verdict::Hold(HELD),
                KEEPS_SYNCS_LONG if send => Verdict::Hold(HELD_LONG),
                BREAKS if send => Verdict::Answer(
                    500,
                    json!({ "errcode": "M_UNKNOWN", "error": "Internal server error" }),
                ),
                FORBIDS if send => Verdict::Answer(
                    403,
                    json!({ "errcode": "M_FORBIDDEN", "error": "Not here" }),
                ),
                _ => Verdict::Forward,
            }
        }
    })
    .await;
    let dir = data_dir(&format!("quiet-sends-{name}"));
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let account = login(&mut ui, &proxy.url, &accounts[0]).await;
    let room_id = ui
        .request::<p::RoomCreate>(
            Some(&account),
            CreateRoomParams {
                request: json!({ "name": "Busy homeserver" }),
            },
        )
        .await
        .room_id;
    joined_in_list(&mut ui, &account, &room_id).await;
    let timeline = ui
        .subscribe::<p::Timeline>(Some(&account), live_timeline(&room_id))
        .await;
    Some(Opened {
        ui,
        account,
        how,
        tries,
        redactions,
        timeline,
        room_id,
        backend,
        dir,
    })
}

/// The row of a message, by what it says.
fn row<'a>(list: &'a [Value], body: &str) -> Option<&'a Value> {
    messages(list)
        .into_iter()
        .find(|(_, text)| *text == body)
        .map(|(item, _)| item)
}

fn is(state: &Value, t: &str) -> bool {
    state["t"] == t
}

impl Opened {
    async fn send(&mut self, body: &str) {
        let (account, room_id) = (self.account.clone(), self.room_id.clone());
        send_text_with_txn(&mut self.ui, &account, &room_id, body, body).await;
    }

    /// Follows what the message shows until it is sent or `enough`, and
    /// gives every state it was in, in order. `seen` is told of each.
    async fn follow(
        &mut self,
        body: &str,
        mut seen: impl FnMut(&[Value]),
        enough: impl Fn(&Value) -> bool,
    ) -> Vec<Value> {
        let timeline = self.timeline;
        let mut states: Vec<Value> = Vec::new();
        self.ui
            .until_within(Duration::from_secs(240), "the message to go out", |ui| {
                let item = row(&ui.replica(timeline).list, body)?;
                let state = &item["sendState"];
                if !state.is_null() && states.last() != Some(state) {
                    states.push(state.clone());
                    seen(&states);
                }
                (item["eventId"].is_string() || enough(state)).then_some(())
            })
            .await;
        eprintln!("{body}: {states:#?}");
        states
    }

    /// The message as the homeserver has it, by what it says.
    async fn on_the_homeserver(&mut self, body: &str) -> Option<Value> {
        let params = RawRequestParams {
            method: "GET".to_owned(),
            path: format!("/_matrix/client/v3/rooms/{}/messages", self.room_id),
            query: Some(vec![
                ("dir".to_owned(), "b".to_owned()),
                ("limit".to_owned(), "30".to_owned()),
            ]),
            body: None,
        };
        let page = self
            .ui
            .request::<p::RawRequest>(Some(&self.account), params)
            .await;
        let events = page["chunk"].as_array().unwrap();
        let said = |event: &&Value| event["content"]["body"] == body;
        events.iter().find(said).cloned()
    }

    /// Whether the homeserver has a reaction to the event.
    async fn reaction_to(&mut self, event_id: &str) -> bool {
        let params = RawRequestParams {
            method: "GET".to_owned(),
            path: format!("/_matrix/client/v3/rooms/{}/messages", self.room_id),
            query: Some(vec![
                ("dir".to_owned(), "b".to_owned()),
                ("limit".to_owned(), "30".to_owned()),
            ]),
            body: None,
        };
        let page = self
            .ui
            .request::<p::RawRequest>(Some(&self.account), params)
            .await;
        let events = page["chunk"].as_array().unwrap();
        events
            .iter()
            .any(|event| event["content"]["m.relates_to"]["event_id"] == event_id)
    }

    /// Deletes a message that is not sent yet.
    async fn take_back(&mut self, body: &str) {
        // One that is being tried right then is not taken back.
        loop {
            let item = row(&self.ui.replica(self.timeline).list, body).unwrap();
            assert!(!item["eventId"].is_string(), "{item:#?}");
            let params = ItemParams {
                room_id: self.room_id.clone(),
                focus: Focus::Live,
                show_hidden: false,
                item_id: item["id"].as_str().unwrap().to_owned(),
            };
            let taken = self
                .ui
                .request::<p::TimelineCancel>(Some(&self.account), params)
                .await;
            if taken.cancelled {
                break;
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    }

    /// Closes the app and opens it again, with the same room open.
    async fn opened_again(mut self) -> Self {
        drop(self.ui);
        self.backend.shutdown().await;
        self.backend = start(&self.dir).await;
        self.ui = Ui::connect(&self.backend);
        self.timeline = self
            .ui
            .subscribe::<p::Timeline>(Some(&self.account), live_timeline(&self.room_id))
            .await;
        self
    }

    async fn close(self) {
        drop(self.ui);
        self.backend.shutdown().await;
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// The states of a message that went out by itself: never failed, always
/// with the same moment it was sent at, and each try after the first one
/// both waited for and shown as under way.
fn went_out_by_itself(states: &[Value], reason: &str, refusals: usize) {
    assert!(
        !states.iter().any(|state| is(state, "failed")),
        "{states:#?}"
    );
    let since = &states[0]["since"];
    assert!(since.is_u64(), "{states:#?}");
    for state in states.iter().filter(|state| !is(state, "sent")) {
        assert_eq!(&state["since"], since, "{states:#?}");
    }
    for state in states {
        if is(state, "waiting") || is(state, "retrying") {
            assert_eq!(state["reason"]["t"], reason, "{states:#?}");
        }
    }
    assert!(waits(states) >= refusals, "{states:#?}");
    assert!(
        states.iter().filter(|state| is(state, "retrying")).count() >= refusals,
        "{states:#?}"
    );
}

/// How many waits for another try the states have.
fn waits(states: &[Value]) -> usize {
    let mut waits: Vec<_> = states
        .iter()
        .filter(|state| is(state, "waiting") && state["forHomeserver"] == false)
        .map(|state| state["until"].as_u64())
        .collect();
    waits.dedup();
    waits.len()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_message_refused_once_goes_out_without_failing() {
    let Some(mut open) = opened("once").await else {
        return;
    };
    let how = open.how.clone();
    how.store(REFUSES, SeqCst);
    open.send("refused once").await;
    let states = open
        .follow(
            "refused once",
            |states| {
                if waits(states) == 1 {
                    how.store(PASSES, SeqCst);
                }
            },
            |_| false,
        )
        .await;
    went_out_by_itself(&states, "refused", 1);
    open.close().await;
}

/// The homeserver refuses in a burst, then takes long over its answer: the
/// message shows the try under way for as long as that takes.
#[tokio::test(flavor = "multi_thread")]
async fn a_message_refused_then_answered_slowly_goes_out_without_failing() {
    let Some(mut open) = opened("slow").await else {
        return;
    };
    let how = open.how.clone();
    how.store(REFUSES, SeqCst);
    let started = std::time::Instant::now();
    open.send("refused, then slow").await;
    let states = open
        .follow(
            "refused, then slow",
            |states| {
                if waits(states) == 3 {
                    how.store(SLOW, SeqCst);
                }
            },
            |_| false,
        )
        .await;
    went_out_by_itself(&states, "refused", 3);
    assert!(started.elapsed() > SLOW_BY, "nothing was answered slowly");

    // One that is only answered slowly was never refused.
    open.send("only slow").await;
    let states = open.follow("only slow", |_| {}, |_| false).await;
    assert!(
        states
            .iter()
            .all(|state| is(state, "pending") || is(state, "sent")),
        "{states:#?}"
    );
    open.close().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_message_whose_encryption_check_is_refused_goes_out_without_failing() {
    let Some(mut open) = opened("check").await else {
        return;
    };
    let how = open.how.clone();
    how.store(REFUSES_CHECKS, SeqCst);
    open.send("checked first").await;
    let states = open
        .follow(
            "checked first",
            |states| {
                if waits(states) == 2 {
                    how.store(PASSES, SeqCst);
                }
            },
            |_| false,
        )
        .await;
    went_out_by_itself(&states, "encryptionCheck", 2);
    open.close().await;
}

/// A message the homeserver refuses for good says so at once, and why; the
/// one after it waits, without failing; both go out on a retry.
#[tokio::test(flavor = "multi_thread")]
async fn a_message_given_up_on_says_so_at_once() {
    let Some(mut open) = opened("forbidden").await else {
        return;
    };
    let how = open.how.clone();
    how.store(FORBIDS, SeqCst);
    open.send("forbidden").await;
    let states = open
        .follow("forbidden", |_| {}, |state| is(state, "failed"))
        .await;
    let last = states.last().unwrap();
    assert!(is(last, "failed"), "{states:#?}");
    assert_eq!(last["reason"]["t"], "forbidden", "{states:#?}");
    assert!(
        states[..states.len() - 1]
            .iter()
            .all(|state| is(state, "pending")),
        "{states:#?}"
    );
    open.send("behind it").await;
    let states = open
        .follow("behind it", |_| {}, |state| is(state, "waiting"))
        .await;
    assert_eq!(states.last().unwrap()["reason"]["t"], "earlier");

    how.store(PASSES, SeqCst);
    let item_id = row(&open.ui.replica(open.timeline).list, "forbidden").unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let (account, room_id) = (open.account.clone(), open.room_id.clone());
    open.ui
        .request::<p::TimelineRetry>(
            Some(&account),
            ItemParams {
                room_id,
                focus: Focus::Live,
                show_hidden: false,
                item_id,
            },
        )
        .await;
    let states = open.follow("behind it", |_| {}, |_| false).await;
    assert!(
        !states.iter().any(|state| is(state, "failed")),
        "{states:#?}"
    );
    open.follow("forbidden", |_| {}, |_| false).await;
    open.close().await;
}

/// An edit the homeserver fails at twice goes out by itself, as the same
/// request each time.
#[tokio::test(flavor = "multi_thread")]
async fn an_edit_failed_at_goes_out_as_the_same_request() {
    let Some(mut open) = opened("edit").await else {
        return;
    };
    open.send("before").await;
    open.follow("before", |_| {}, |_| false).await;
    let item_id = row(&open.ui.replica(open.timeline).list, "before").unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let (how, tries) = (open.how.clone(), open.tries.clone());
    tries.lock().unwrap().clear();
    how.store(BREAKS, SeqCst);
    let mended = tokio::spawn({
        let tries = tries.clone();
        async move {
            while tries.lock().unwrap().len() < 2 {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            how.store(PASSES, SeqCst);
        }
    });
    let (account, room_id) = (open.account.clone(), open.room_id.clone());
    let edited = open
        .ui
        .request::<p::TimelineEdit>(
            Some(&account),
            EditParams {
                room_id,
                focus: Focus::Live,
                show_hidden: false,
                item_id,
                content: json!({ "msgtype": "m.text", "body": "after" }),
                mentions: None,
                edit_id: None,
            },
        )
        .await;
    mended.abort();
    assert!(edited.event_id.is_some());
    let tries = tries.lock().unwrap().clone();
    assert!(tries.len() > 2, "{tries:?}");
    assert!(tries.iter().all(|path| *path == tries[0]), "{tries:?}");
    open.close().await;
}

/// An edit that could not even be tried for a minute, as the homeserver would
/// not say whether the room is encrypted, goes out once it does.
#[tokio::test(flavor = "multi_thread")]
async fn an_edit_held_for_long_goes_out() {
    let Some(mut open) = opened("held-edit").await else {
        return;
    };
    open.send("before").await;
    open.follow("before", |_| {}, |_| false).await;
    let item_id = row(&open.ui.replica(open.timeline).list, "before").unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let how = open.how.clone();
    how.store(REFUSES_CHECKS, SeqCst);
    open.tries.lock().unwrap().clear();
    let edit = open.ui.start::<p::TimelineEdit>(
        Some(&open.account),
        EditParams {
            room_id: open.room_id.clone(),
            focus: Focus::Live,
            show_hidden: false,
            item_id,
            content: json!({ "msgtype": "m.text", "body": "after" }),
            mentions: None,
            edit_id: None,
        },
    );
    tokio::time::sleep(Duration::from_secs(60)).await;
    assert!(open.tries.lock().unwrap().is_empty());
    how.store(PASSES, SeqCst);
    let edited = open.ui.answer::<p::TimelineEdit>(edit).await;
    assert!(edited.expect("edited").event_id.is_some());
    assert_eq!(open.tries.lock().unwrap().len(), 1);
    open.close().await;
}

/// An edit the homeserver refuses for a while goes out when that is over, and
/// can be canceled until then; one refused for longer than an edit is tried
/// for fails at once.
#[tokio::test(flavor = "multi_thread")]
async fn an_edit_waits_as_long_as_the_homeserver_asks() {
    let Some(mut open) = opened("asked-edit").await else {
        return;
    };
    open.send("before").await;
    open.follow("before", |_| {}, |_| false).await;
    let item_id = row(&open.ui.replica(open.timeline).list, "before").unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let edit = |body: &str| EditParams {
        room_id: open.room_id.clone(),
        focus: Focus::Live,
        show_hidden: false,
        item_id: item_id.clone(),
        content: json!({ "msgtype": "m.text", "body": body }),
        mentions: None,
        edit_id: Some(body.to_owned()),
    };
    let (long, canceled, waited) = (edit("long"), edit("canceled"), edit("waited"));
    let account = open.account.clone();
    let tried = |open: &Opened| std::mem::take(&mut *open.tries.lock().unwrap()).len();
    tried(&open);

    open.how.store(ASKS_FOR_LONG, SeqCst);
    let started = std::time::Instant::now();
    let edit = open.ui.start::<p::TimelineEdit>(Some(&account), long);
    let refused = open.ui.answer::<p::TimelineEdit>(edit).await;
    assert!(refused.is_err(), "{refused:?}");
    assert!(started.elapsed() < Duration::from_secs(10));
    assert_eq!(tried(&open), 0);

    open.how.store(ASKS_TO_WAIT, SeqCst);
    let edit = open.ui.start::<p::TimelineEdit>(Some(&account), canceled);
    tokio::time::sleep(Duration::from_secs(5)).await;
    let started = std::time::Instant::now();
    let cancel = CancelEditParams {
        edit_id: "canceled".to_owned(),
    };
    open.ui
        .request::<p::TimelineCancelEdit>(Some(&account), cancel)
        .await;
    let refused = open.ui.answer::<p::TimelineEdit>(edit).await;
    assert!(refused.is_err(), "{refused:?}");
    assert!(started.elapsed() < Duration::from_secs(5));
    assert_eq!(tried(&open), 1);

    open.how.store(ASKS_TO_WAIT, SeqCst);
    let started = std::time::Instant::now();
    let edit = open.ui.start::<p::TimelineEdit>(Some(&account), waited);
    let edited = open.ui.answer::<p::TimelineEdit>(edit).await;
    assert!(edited.expect("edited").event_id.is_some());
    assert!(started.elapsed() >= ASKED);
    assert_eq!(tried(&open), 2, "asked again before the time was over");
    open.close().await;
}

/// An edit made while its message was being sent, and refused for good, says
/// so on the message, is tried again and taken back like a message, and then
/// holds nothing back.
#[tokio::test(flavor = "multi_thread")]
async fn a_refused_edit_says_so_on_its_message() {
    let Some(mut open) = opened("refused-edit").await else {
        return;
    };
    let shown = |list: &[Value]| {
        let (item, body) = messages(list).into_iter().next()?;
        Some((item.clone(), body.to_owned()))
    };
    open.how.store(SLOW, SeqCst);
    open.send("before").await;
    let (timeline, wait) = (open.timeline, Duration::from_secs(120));
    let item = open
        .ui
        .until_within(wait, "the message to be on its way", |ui| {
            let (item, _) = shown(&ui.replica(timeline).list)?;
            (!open.tries.lock().unwrap().is_empty()).then_some(item)
        })
        .await;
    open.how.store(FORBIDS, SeqCst);
    let account = open.account.clone();
    let of = |item: &Value| ItemParams {
        room_id: open.room_id.clone(),
        focus: Focus::Live,
        show_hidden: false,
        item_id: item["id"].as_str().unwrap().to_owned(),
    };
    let edit = EditParams {
        room_id: open.room_id.clone(),
        focus: Focus::Live,
        show_hidden: false,
        item_id: of(&item).item_id,
        content: json!({ "msgtype": "m.text", "body": "after" }),
        mentions: None,
        edit_id: None,
    };
    open.ui
        .request::<p::TimelineEdit>(Some(&account), edit)
        .await;
    let failed = |list: &[Value]| {
        let (item, body) = shown(list)?;
        let state = &item["sendState"];
        let failed = is(state, "failed") && state["reason"]["t"] == "forbidden";
        (failed && body == "before" && item["eventId"].is_string()).then_some(item)
    };
    let item = open
        .ui
        .until_within(wait, "the edit to have failed", |ui| {
            failed(&ui.replica(timeline).list)
        })
        .await;

    let tried = open.tries.lock().unwrap().len();
    open.ui
        .request::<p::TimelineRetry>(Some(&account), of(&item))
        .await;
    while open.tries.lock().unwrap().len() == tried {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let item = open
        .ui
        .until_within(wait, "it to have failed again", |ui| {
            failed(&ui.replica(timeline).list)
        })
        .await;
    let taken = open
        .ui
        .request::<p::TimelineCancel>(Some(&account), of(&item))
        .await;
    assert!(taken.cancelled);
    open.ui
        .until_within(wait, "nothing to be said of it", |ui| {
            let (item, body) = shown(&ui.replica(timeline).list)?;
            (body == "before" && item["sendState"].is_null()).then_some(())
        })
        .await;
    open.how.store(PASSES, SeqCst);
    open.send("behind it").await;
    open.follow("behind it", |_| {}, |_| false).await;
    open.close().await;
}

/// A reaction arrives, its answer is lost, and it is sent again before a sync
/// brings it, which some homeservers call a duplicate. It stays, for everybody;
/// one that is taken back while it is sent again is gone for everybody, also if
/// a sync brings it before the answer.
#[tokio::test(flavor = "multi_thread")]
async fn a_reaction_whose_answer_was_lost_stays_unless_it_is_taken_back() {
    let Some(mut open) = opened("reaction").await else {
        return;
    };
    let account = open.account.clone();
    let timeline = open.timeline;
    for (body, next, taken_back, comes_first) in [
        ("a good one", "after it", false, false),
        ("a bad one", "after that", true, false),
        ("a worse one", "after them all", true, true),
    ] {
        open.send(body).await;
        open.follow(body, |_| {}, |_| false).await;
        let item = row(&open.ui.replica(timeline).list, body).unwrap();
        let react = ReactParams {
            room_id: open.room_id.clone(),
            focus: Focus::Live,
            show_hidden: false,
            item_id: item["id"].as_str().unwrap().to_owned(),
            key: "👍".to_owned(),
            shortcode: None,
            join: None,
        };
        let message = item["eventId"].as_str().unwrap().to_owned();
        let tries = open.tries.clone();
        let tried = async |more_than: usize| {
            let more = async {
                while tries.lock().unwrap().len() <= more_than {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
            };
            let more = tokio::time::timeout(Duration::from_secs(60), more).await;
            more.expect("the reaction is sent");
        };

        let redacted_before = open.redactions.lock().unwrap().len();
        let before = tries.lock().unwrap().len();
        open.how.store(LOSES, SeqCst);
        open.ui
            .request::<p::TimelineReact>(Some(&account), react.clone())
            .await;
        tried(before).await;
        // Its answer is lost on its way.
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert!(open.reaction_to(&message).await);
        let lost = tries.lock().unwrap().len();
        let (how, held) = match comes_first {
            true => (KEEPS_SYNCS_LONG, HELD_LONG),
            false => (KEEPS_SYNCS, HELD),
        };
        open.how.store(how, SeqCst);
        tried(lost).await;
        let answered = tokio::time::Instant::now() + held + Duration::from_secs(1);
        if taken_back {
            open.ui
                .request::<p::TimelineReact>(Some(&account), react)
                .await;
        }
        if comes_first {
            let reactions = |ui: &Ui| {
                let item = row(&ui.replica(timeline).list, body)?.clone();
                Some(item["reactions"].as_array().map_or(0, Vec::len))
            };
            open.ui
                .until_within(HELD, "the reaction to be gone", |ui| {
                    (reactions(ui)? == 0).then_some(())
                })
                .await;
            open.how.store(PASSES, SeqCst);
            // The sync that brings this change brings the reaction before it.
            let path = format!(
                "/_matrix/client/v3/rooms/{}/state/m.room.topic",
                open.room_id
            );
            let meanwhile = RawRequestParams {
                method: "PUT".to_owned(),
                path,
                query: None,
                body: Some(json!({ "topic": "Meanwhile" })),
            };
            let changed = open
                .ui
                .request::<p::RawRequest>(Some(&account), meanwhile)
                .await;
            open.ui
                .until_within(HELD_LONG, "the sync after the reaction", |ui| {
                    assert_eq!(reactions(ui)?, 0);
                    let list = &ui.replica(timeline).list;
                    let came = |item: &Value| item["eventId"] == changed["event_id"];
                    list.iter().any(came).then_some(())
                })
                .await;
            assert!(tokio::time::Instant::now() < answered);
        }
        tokio::time::sleep_until(answered).await;
        open.how.store(PASSES, SeqCst);

        // It comes after the reaction in the sync.
        open.send(next).await;
        open.follow(next, |_| {}, |_| false).await;
        tokio::time::sleep(Duration::from_secs(5)).await;
        assert_eq!(open.reaction_to(&message).await, !taken_back);
        let list = &open.ui.replica(timeline).list;
        let reactions = &row(list, body).unwrap()["reactions"];
        let shown = reactions.as_array().map_or(0, Vec::len);
        assert_eq!(shown, usize::from(!taken_back), "{reactions:#?}");
        let redacted = open.redactions.lock().unwrap().len() - redacted_before;
        assert_eq!(redacted, usize::from(taken_back));
    }
    open.close().await;
}

/// A message deleted while it waits for its next try is not sent again. One
/// that had arrived, with its answer lost, never shows again, and is deleted
/// on the homeserver once a sync brings it; one that had not is not heard of
/// again.
#[tokio::test(flavor = "multi_thread")]
async fn a_deleted_message_whose_answer_was_lost_is_deleted_for_everybody() {
    let Some(mut open) = opened("deleted").await else {
        return;
    };
    for (how, body, next) in [
        (LOSES, "in the wrong room", "after it"),
        (BREAKS, "never there", "after that"),
    ] {
        open.how.store(how, SeqCst);
        open.send(body).await;
        open.follow(body, |_| {}, |state| is(state, "waiting"))
            .await;
        open.take_back(body).await;
        let tried = open.tries.lock().unwrap().len();
        let there = open.on_the_homeserver(body).await;
        assert_eq!(there.is_some(), how == LOSES, "{there:#?}");
        assert!(open.redactions.lock().unwrap().is_empty() || how == BREAKS);

        let timeline = open.timeline;
        open.ui
            .until_within(Duration::from_secs(60), "the message to be gone", |ui| {
                row(&ui.replica(timeline).list, body)
                    .is_none()
                    .then_some(())
            })
            .await;
        open.how.store(PASSES, SeqCst);
        open.send(next).await;
        let mut came_back = false;
        let redactions = open.redactions.clone();
        open.ui
            .until_within(Duration::from_secs(120), "the next message", |ui| {
                let list = &ui.replica(timeline).list;
                came_back |= row(list, body).is_some();
                let sent = row(list, next).is_some_and(|item| item["eventId"].is_string());
                (sent && !redactions.lock().unwrap().is_empty()).then_some(())
            })
            .await;
        tokio::time::sleep(Duration::from_secs(5)).await;
        let list = &open.ui.replica(timeline).list;
        assert!(!came_back && row(list, body).is_none(), "{list:#?}");
        if let Some(event) = there {
            let id = event["event_id"].as_str().unwrap();
            assert!(!list.iter().any(|item| item["eventId"] == id), "{list:#?}");
        }
        assert!(open.on_the_homeserver(body).await.is_none());
        // Once, for the one that had arrived.
        assert_eq!(open.redactions.lock().unwrap().len(), 1);
        // The next message alone.
        assert_eq!(open.tries.lock().unwrap().len(), tried + 1);
    }
    open.close().await;
}

/// A message whose answer was lost is edited while it waits for its next try.
/// The sync then brings it as it was first sent, before the edit can go out: it
/// reads as edited all along, and is edited on the homeserver in the end.
#[tokio::test(flavor = "multi_thread")]
async fn a_message_edited_after_a_lost_answer_never_reads_as_before() {
    let Some(mut open) = opened("lost-edit").await else {
        return;
    };
    let (account, timeline) = (open.account.clone(), open.timeline);
    let (before, after) = ("we go by trian", "we go by train");
    open.how.store(LOSES, SeqCst);
    open.send(before).await;
    open.follow(before, |_| {}, |state| is(state, "waiting"))
        .await;
    let item = row(&open.ui.replica(timeline).list, before).unwrap();
    assert!(!item["eventId"].is_string(), "{item:#?}");
    let edit = EditParams {
        room_id: open.room_id.clone(),
        focus: Focus::Live,
        show_hidden: false,
        item_id: item["id"].as_str().unwrap().to_owned(),
        content: json!({ "msgtype": "m.text", "body": after }),
        mentions: None,
        edit_id: None,
    };
    open.ui
        .request::<p::TimelineEdit>(Some(&account), edit)
        .await;

    // The sync gets through, and no message does.
    open.how.store(BREAKS, SeqCst);
    let mut edited = false;
    let mut went_back = false;
    let mut watch = |list: &[Value]| {
        let now = row(list, after);
        edited |= now.is_some();
        went_back |= edited && (now.is_none() || row(list, before).is_some());
        assert!(!went_back, "{list:#?}");
        now.is_some_and(|item| item["eventId"].is_string())
    };
    let wait = Duration::from_secs(120);
    open.ui
        .until_within(wait, "the message as the homeserver has it", |ui| {
            watch(&ui.replica(timeline).list).then_some(())
        })
        .await;
    let there = format!("* {after}");
    assert!(open.on_the_homeserver(&there).await.is_none());
    open.how.store(PASSES, SeqCst);
    while open.on_the_homeserver(&there).await.is_none() {
        watch(&open.ui.replica(timeline).list);
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    open.ui
        .until_within(wait, "the edit to be sent", |ui| {
            let list = &ui.replica(timeline).list;
            watch(list);
            let item = row(list, after)?;
            (item["edited"] == true && item["sendState"].is_null()).then_some(())
        })
        .await;
    open.close().await;
}

/// A message and a reaction arrived with their answers lost, and are taken back.
/// The app closes before a sync brings them: once it is open again, neither
/// shows, and each is redacted once.
#[tokio::test(flavor = "multi_thread")]
async fn what_was_taken_back_is_deleted_for_everybody_after_a_restart() {
    let Some(mut open) = opened("restart").await else {
        return;
    };
    let account = open.account.clone();
    let (stays, body, next) = ("one to react to", "in the wrong room", "after it");
    open.send(stays).await;
    open.follow(stays, |_| {}, |_| false).await;
    let item = row(&open.ui.replica(open.timeline).list, stays).unwrap();
    let message = item["eventId"].as_str().unwrap().to_owned();
    let react = ReactParams {
        room_id: open.room_id.clone(),
        focus: Focus::Live,
        show_hidden: false,
        item_id: item["id"].as_str().unwrap().to_owned(),
        key: "👍".to_owned(),
        shortcode: None,
        join: None,
    };

    for taken_back in ["reaction", "message"] {
        let redacted_before = open.redactions.lock().unwrap().len();
        let before = open.tries.lock().unwrap().len();
        open.how.store(LOSES, SeqCst);
        if taken_back == "reaction" {
            open.ui
                .request::<p::TimelineReact>(Some(&account), react.clone())
                .await;
            let tries = open.tries.clone();
            open.ui
                .until_within(Duration::from_secs(60), "the reaction's try", |_| {
                    (tries.lock().unwrap().len() > before).then_some(())
                })
                .await;
            // Its answer is lost on its way.
            tokio::time::sleep(Duration::from_secs(1)).await;
            assert!(open.reaction_to(&message).await);
            open.ui
                .request::<p::TimelineReact>(Some(&account), react.clone())
                .await;
        } else {
            open.send(body).await;
            open.follow(body, |_| {}, |state| is(state, "waiting"))
                .await;
            assert!(open.on_the_homeserver(body).await.is_some());
            open.take_back(body).await;
        }

        open = open.opened_again().await;
        let tried = open.tries.lock().unwrap().len();
        open.how.store(PASSES, SeqCst);
        let (timeline, redactions) = (open.timeline, open.redactions.clone());
        let next = format!("{next}: {taken_back}");
        let mut opened = false;
        open.ui
            .until_within(Duration::from_secs(120), "the redaction", |ui| {
                let list = &ui.replica(timeline).list;
                assert!(row(list, body).is_none(), "{list:#?}");
                if let Some(item) = row(list, stays) {
                    opened = true;
                    let shown = item["reactions"].as_array().map_or(0, Vec::len);
                    assert_eq!(shown, 0, "{item:#?}");
                }
                (opened && redactions.lock().unwrap().len() > redacted_before).then_some(())
            })
            .await;
        open.send(&next).await;
        open.follow(&next, |_| {}, |_| false).await;
        tokio::time::sleep(Duration::from_secs(5)).await;
        assert!(!open.reaction_to(&message).await);
        assert!(open.on_the_homeserver(body).await.is_none());
        assert_eq!(open.redactions.lock().unwrap().len(), redacted_before + 1);
        // The next message alone: what was taken back is not sent again.
        assert_eq!(open.tries.lock().unwrap().len(), tried + 1);
    }
    open.close().await;
}
