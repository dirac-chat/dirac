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
    CreateRoomParams, EditParams, Focus, ItemParams, Ui, Value, Verdict, data_dir, joined_in_list,
    json, live, live_timeline, login, messages, p, send_text_with_txn, start, tokio,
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

struct Opened {
    ui: Ui,
    account: String,
    how: Arc<AtomicU8>,
    /// The path of every message, a try each.
    tries: Arc<std::sync::Mutex<Vec<String>>>,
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
    let proxy = Proxy::start(&homeserver, {
        let (how, tries) = (how.clone(), tries.clone());
        move |seen: &Seen<'_>| {
            let send = seen.method == "PUT" && seen.path.contains("/send/");
            if send {
                tries.lock().unwrap().push(seen.path.to_string());
            }
            let check = seen.method == "GET" && seen.path.contains("/state/m.room.encryption");
            let refusal = || {
                Verdict::Answer(
                    429,
                    json!({ "errcode": "M_LIMIT_EXCEEDED", "error": "Too many requests" }),
                )
            };
            match how.load(SeqCst) {
                REFUSES if send => refusal(),
                REFUSES_CHECKS if check => refusal(),
                SLOW if send => Verdict::Hold(SLOW_BY),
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
