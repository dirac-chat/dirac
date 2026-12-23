//! The settings of a whole account, with a homeserver of the test's own.

use std::{
    collections::{BTreeMap, VecDeque},
    time::Instant,
};

use dirac_protocol::settings::{SettingChange, SettingsKept, SettingsProblem};
use serde_json::json;

use super::*;
use crate::account::{auth::tests, fake};

const PREFERENCES: &str = "chat.dirac.preferences";

/// The homeserver's side of the account's data.
#[derive(Default)]
struct Home {
    /// Counts the changes: the position of a sync is the last one it told.
    at: u64,
    events: BTreeMap<String, (u64, Value)>,
    /// The writes of the settings' events, refused ones included, and when.
    asked: Vec<(Instant, Value)>,
    /// What the next writes are answered instead of being taken.
    refusals: VecDeque<(u16, Value)>,
    /// Every connection drops.
    away: bool,
}

type Shared = Arc<Mutex<Home>>;

impl Home {
    fn put(&mut self, event_type: &str, content: Value) {
        self.at += 1;
        self.events
            .insert(event_type.to_owned(), (self.at, content));
    }

    fn has(&self, name: &str) -> Value {
        self.events
            .get(PREFERENCES)
            .map_or(Value::Null, |(_, content)| content["s"][name]["v"].clone())
    }
}

fn answer(home: &Shared, received: &fake::Received) -> Option<(u16, Value)> {
    if home.lock().unwrap().away {
        return Some((0, Value::Null));
    }
    if received
        .path
        .ends_with("/org.matrix.simplified_msc3575/sync")
    {
        std::thread::sleep(Duration::from_millis(50));
        let home = home.lock().unwrap();
        let from = received
            .target
            .split(['?', '&'])
            .find_map(|part| part.strip_prefix("pos=")?.parse::<u64>().ok())
            .unwrap_or(0);
        let mut told = Vec::new();
        if received.body["extensions"]["account_data"]["enabled"] == true {
            for (event_type, (at, content)) in &home.events {
                if *at > from {
                    told.push(json!({ "type": event_type, "content": content }));
                }
            }
        }
        return Some((
            200,
            json!({
                "pos": home.at.to_string(), "lists": {}, "rooms": {},
                "extensions": { "account_data": { "global": told } },
            }),
        ));
    }
    let (_, event_type) = received.path.split_once("/account_data/")?;
    if received.method != "PUT" {
        return None;
    }
    let mut home = home.lock().unwrap();
    if Kind::from_type(event_type).is_some() {
        home.asked.push((Instant::now(), received.body.clone()));
        if let Some(refusal) = home.refusals.pop_front() {
            return Some(refusal);
        }
    }
    home.put(event_type, received.body.clone());
    Some((200, json!({})))
}

fn change(key: &str, value: Value) -> SetSettingsParams {
    SetSettingsParams {
        changes: vec![SettingChange {
            key: key.to_owned(),
            value,
            age: 0,
        }],
    }
}

async fn until(what: &str, mut is: impl FnMut() -> bool) {
    for _ in 0..1500 {
        if is() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("never {what}");
}

fn value(active: &Active, name: &str) -> Option<Value> {
    active.settings.shown.get().you.values.get(name).cloned()
}

async fn known(active: &Active) {
    until("known what the account has", || {
        active.settings.shown.get().you.kept != SettingsKept::Unknown
    })
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_change_reaches_the_account_and_another_device_s_comes_back() {
    let home = Shared::default();
    let of = home.clone();
    let (account, active, dir, log) = tests::signed_in(move |received| answer(&of, received)).await;
    known(&active).await;
    let started = Instant::now();
    active
        .set_settings(change("theme", json!("dark")))
        .await
        .unwrap();
    active
        .set_settings(change("clock24", json!(true)))
        .await
        .unwrap();
    assert!(active.settings.shown.get().you.waiting);
    until("written", || !home.lock().unwrap().asked.is_empty()).await;
    assert!(started.elapsed() >= Duration::from_secs(2), "one write");
    until("done", || !active.settings.shown.get().you.waiting).await;

    // Another device changes one of them and adds another.
    let theirs = {
        let mut home = home.lock().unwrap();
        assert_eq!(home.has("theme"), json!("dark"));
        assert_eq!(home.has("clock24"), json!(true));
        let mut theirs = home.events[PREFERENCES].1.clone();
        let time = theirs["s"]["theme"]["t"].as_u64().unwrap();
        theirs["s"]["theme"] = json!({ "v": "light", "t": time + 1 });
        theirs["s"]["dateFormat"] = json!({ "v": "YYYY-MM-DD", "t": time + 1 });
        home.put(PREFERENCES, theirs.clone());
        theirs
    };
    until("told", || value(&active, "theme") == Some(json!("light"))).await;
    assert_eq!(value(&active, "dateFormat"), Some(json!("YYYY-MM-DD")));
    assert_eq!(value(&active, "clock24"), Some(json!(true)));
    tokio::time::sleep(Duration::from_secs(3)).await;
    {
        let home = home.lock().unwrap();
        assert_eq!(home.asked.len(), 1, "nothing was missing");
        assert_eq!(home.events[PREFERENCES].1, theirs);
    }
    for line in log.lock().unwrap().iter() {
        assert!(!line.contains("/v3/sync"), "{line}");
        let read = line.starts_with("GET ") && line.contains("/account_data/");
        let ours = Kind::ALL
            .into_iter()
            .any(|kind| line.contains(kind.event_type()));
        assert!(!(read && ours), "{line}");
    }
    account.shutdown().await;
    drop((account, active));
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_homeserver_that_asks_for_a_pause_gets_it() {
    let home = Shared::default();
    let of = home.clone();
    let (account, active, dir, _) = tests::signed_in(move |received| answer(&of, received)).await;
    known(&active).await;
    let limit = json!({
        "errcode": "M_LIMIT_EXCEEDED", "error": "slow down", "retry_after_ms": 7000,
    });
    home.lock().unwrap().refusals.push_back((429, limit));
    active
        .set_settings(change("theme", json!("dark")))
        .await
        .unwrap();
    until("asked", || home.lock().unwrap().asked.len() == 1).await;
    // What the user does meanwhile waits as well.
    tokio::time::sleep(Duration::from_millis(500)).await;
    active
        .set_settings(change("clock24", json!(true)))
        .await
        .unwrap();
    assert!(active.settings.shown.get().you.waiting);
    assert_eq!(active.settings.shown.get().you.problem, None);
    until("asked again", || home.lock().unwrap().asked.len() == 2).await;
    {
        let home = home.lock().unwrap();
        let apart = home.asked[1].0 - home.asked[0].0;
        assert!(apart >= Duration::from_millis(6900), "{apart:?}");
        assert_eq!(home.has("theme"), json!("dark"));
        assert_eq!(home.has("clock24"), json!(true));
    }
    account.shutdown().await;
    drop((account, active));
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn what_the_homeserver_refuses_is_said_and_not_repeated() {
    let home = Shared::default();
    let of = home.clone();
    let (account, active, dir, _) = tests::signed_in(move |received| answer(&of, received)).await;
    known(&active).await;
    let refusal = json!({ "errcode": "M_FORBIDDEN", "error": "no" });
    home.lock().unwrap().refusals.push_back((403, refusal));
    active
        .set_settings(change("theme", json!("dark")))
        .await
        .unwrap();
    until("refused", || {
        active.settings.shown.get().you.problem == Some(SettingsProblem::Refused)
    })
    .await;
    assert_eq!(value(&active, "theme"), Some(json!("dark")));
    tokio::time::sleep(Duration::from_secs(6)).await;
    assert_eq!(home.lock().unwrap().asked.len(), 1);
    active
        .set_settings(change("clock24", json!(true)))
        .await
        .unwrap();
    until("taken", || home.lock().unwrap().has("theme") == "dark").await;
    until("done", || !active.settings.shown.get().you.waiting).await;
    assert_eq!(active.settings.shown.get().you.problem, None);
    account.shutdown().await;
    drop((account, active));
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_change_made_without_a_connection_outlives_the_app() {
    let home = Shared::default();
    let of = home.clone();
    let (account, active, dir, _) = tests::signed_in(move |received| answer(&of, received)).await;
    known(&active).await;
    home.lock().unwrap().away = true;
    active
        .set_settings(change("theme", json!("dark")))
        .await
        .unwrap();
    drop(active);
    let (account, active) = tests::restarted(account, &dir).await;
    assert_eq!(value(&active, "theme"), Some(json!("dark")));
    assert!(active.settings.shown.get().you.waiting);
    // Meanwhile another device changed something else.
    {
        let mut home = home.lock().unwrap();
        assert_eq!(home.events.get(PREFERENCES), None);
        let theirs = json!({ "v": 1, "s": { "clock24": { "v": true, "t": 7 } } });
        home.put(PREFERENCES, theirs);
        home.away = false;
    }
    until("written", || home.lock().unwrap().has("theme") == "dark").await;
    assert_eq!(home.lock().unwrap().has("clock24"), json!(true));
    assert_eq!(value(&active, "clock24"), Some(json!(true)));
    account.shutdown().await;
    drop((account, active));
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_sign_out_writes_the_last_change_and_leaves_nothing_here() {
    let home = Shared::default();
    let of = home.clone();
    let (account, active, dir, _) = tests::signed_in(move |received| answer(&of, received)).await;
    known(&active).await;
    active
        .set_settings(change("theme", json!("dark")))
        .await
        .unwrap();
    let host = active.settings.host.clone();
    assert!(host.load(&record_key("slot")).await.unwrap().is_some());
    drop(active);
    let inner = account.inner.clone();
    inner.logout(&inner.bind(None)).await.unwrap();
    assert_eq!(home.lock().unwrap().has("theme"), json!("dark"));
    assert_eq!(host.load(&record_key("slot")).await.unwrap(), None);
    account.shutdown().await;
    drop((account, inner));
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_unread_rules_follow_a_change_made_elsewhere_without_a_ui() {
    use dirac_protocol::notifications::{MessageLevel, UnreadRules};
    const ACCOUNT: &str = "chat.dirac.account_settings";
    let home = Shared::default();
    let of = home.clone();
    let (account, active, dir, _) = tests::signed_in(move |received| answer(&of, received)).await;
    known(&active).await;
    let given = UnreadRules {
        from_settings: true,
        ..UnreadRules::default()
    };
    account.inner.set_unread_rules(given).await.unwrap();
    let level = |active: &Active| active.rules().rules.defaults.room;
    assert_eq!(level(&active), MessageLevel::ShowUnread);
    let says = |level: &str, time: u64| {
        let theirs = json!({ "v": 1, "s": { "levels.room": { "v": level, "t": time } } });
        home.lock().unwrap().put(ACCOUNT, theirs);
    };
    says("notifyLoud", 7);
    until("followed", || level(&active) == MessageLevel::NotifyLoud).await;

    // The next start knows it before it hears of the homeserver.
    home.lock().unwrap().away = true;
    drop(active);
    let (account, active) = tests::restarted(account, &dir).await;
    assert_eq!(level(&active), MessageLevel::NotifyLoud);
    says("ignore", 8);
    home.lock().unwrap().away = false;
    until("followed", || level(&active) == MessageLevel::Ignore).await;
    account.shutdown().await;
    drop((account, active));
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_record_that_cannot_be_read_does_not_stop_a_start() {
    let home = Shared::default();
    let of = home.clone();
    let (account, active, dir, _) = tests::signed_in(move |received| answer(&of, received)).await;
    known(&active).await;
    active
        .set_settings(change("theme", json!("dark")))
        .await
        .unwrap();
    until("written", || home.lock().unwrap().has("theme") == "dark").await;
    until("done", || !active.settings.shown.get().you.waiting).await;
    let mut account = account;
    let mut active = active;
    for damaged in [
        "",
        "{\"user\":",
        "7",
        r#"{"user":"@me:example.org","record":{"known":[]}}"#,
    ] {
        let host = active.settings.host.clone();
        drop(active);
        account.shutdown().await;
        host.save(&record_key("slot"), damaged).await.unwrap();
        (account, active) = tests::restarted(account, &dir).await;
        // The account has it.
        until("back", || value(&active, "theme") == Some(json!("dark"))).await;
    }
    assert_eq!(home.lock().unwrap().asked.len(), 1, "nothing is written");
    account.shutdown().await;
    drop((account, active));
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn a_content_has_one_print_however_it_is_written() {
    let one = print(r#"{"v":1,"s":{"theme":{"v":"dark","t":5}}}"#);
    assert_eq!(
        one,
        print(r#"{ "s": {"theme":{"t":5,"v":"dark"}}, "v": 1 }"#)
    );
    assert_ne!(one, print(r#"{"v":1,"s":{"theme":{"v":"dark","t":6}}}"#));
    assert_ne!(print("not JSON"), 0);
}
