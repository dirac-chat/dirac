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
    /// The account's encryption keys, as `/keys/query` serves them; none
    /// are taken while `without_keys`.
    keys: Value,
    without_keys: bool,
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

/// Keeps and serves the keys of the account's one device and its identity.
fn answer_keys(home: &mut Home, received: &fake::Received) -> Option<(u16, Value)> {
    const ME: &str = "@me:example.org";
    let (_, what) = received.path.split_once("/_matrix/client/v3/keys/")?;
    let body = &received.body;
    match what {
        "upload" => {
            if body["device_keys"].is_object() {
                let device = body["device_keys"]["device_id"].as_str()?;
                home.keys["device_keys"][ME][device] = body["device_keys"].clone();
            }
            let counts = json!({ "one_time_key_counts": { "signed_curve25519": 50 } });
            Some((200, counts))
        }
        "device_signing/upload" if home.without_keys => {
            Some((403, json!({ "errcode": "M_FORBIDDEN", "error": "no" })))
        }
        "device_signing/upload" => {
            for (sent, served) in [
                ("master_key", "master_keys"),
                ("self_signing_key", "self_signing_keys"),
                ("user_signing_key", "user_signing_keys"),
            ] {
                home.keys[served][ME] = body[sent].clone();
            }
            Some((200, json!({})))
        }
        "signatures/upload" => {
            for (device, signed) in body[ME].as_object()? {
                let known = &mut home.keys["device_keys"][ME][device];
                if let Some(signatures) = signed["signatures"][ME].as_object()
                    && known.is_object()
                {
                    for (key, signature) in signatures {
                        known["signatures"][ME][key] = signature.clone();
                    }
                }
            }
            Some((200, json!({ "failures": {} })))
        }
        "query" => {
            // Of an account without any it says so, as a homeserver does:
            // the setup of the identity asks once, maybe before the device
            // sent its keys.
            let mut keys = home.keys.clone();
            if !keys["device_keys"][ME].is_object() {
                keys["device_keys"][ME] = json!({});
            }
            Some((200, keys))
        }
        _ => None,
    }
}

fn answer(home: &Shared, received: &fake::Received) -> Option<(u16, Value)> {
    if home.lock().unwrap().away {
        return Some((0, Value::Null));
    }
    if let Some(answer) = answer_keys(&mut home.lock().unwrap(), received) {
        return Some(answer);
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
        later: false,
    }
}

async fn until(what: &str, is: impl FnMut() -> bool) {
    until_or_say(what, is, String::new).await;
}

/// `until`, with what is `known` when it never is.
async fn until_or_say(what: &str, mut is: impl FnMut() -> bool, known: impl Fn() -> String) {
    for _ in 0..1500 {
        if is() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("never {what}: {}", known());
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
        .set_settings(change("monochrome", json!(true)))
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
        assert_eq!(home.has("monochrome"), json!(true));
        let mut theirs = home.events[PREFERENCES].1.clone();
        let time = theirs["s"]["theme"]["t"].as_u64().unwrap();
        theirs["s"]["theme"] = json!({ "v": "light", "t": time + 1 });
        theirs["s"]["messageLayout"] = json!({ "v": "compact", "t": time + 1 });
        home.put(PREFERENCES, theirs.clone());
        theirs
    };
    until("told", || value(&active, "theme") == Some(json!("light"))).await;
    assert_eq!(value(&active, "messageLayout"), Some(json!("compact")));
    assert_eq!(value(&active, "monochrome"), Some(json!(true)));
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
        .set_settings(change("monochrome", json!(true)))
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
        assert_eq!(home.has("monochrome"), json!(true));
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
        .set_settings(change("monochrome", json!(true)))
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
        let theirs = json!({ "v": 1, "s": { "monochrome": { "v": true, "t": 7 } } });
        home.put(PREFERENCES, theirs);
        home.away = false;
    }
    until("written", || home.lock().unwrap().has("theme") == "dark").await;
    assert_eq!(home.lock().unwrap().has("monochrome"), json!(true));
    assert_eq!(value(&active, "monochrome"), Some(json!(true)));
    account.shutdown().await;
    drop((account, active));
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_sign_out_writes_the_last_change_and_leaves_nothing_here() {
    let home = Shared::default();
    let of = home.clone();
    let (account, active, dir, log) = tests::signed_in(move |received| answer(&of, received)).await;
    known(&active).await;
    active
        .set_settings(change("theme", json!("dark")))
        .await
        .unwrap();
    let host = active.settings.host.clone();
    assert!(host.load(&record_key("slot")).await.unwrap().is_some());
    let shown = active.settings.shown.subscribe();
    drop(active);
    let inner = account.inner.clone();
    let asked_before = log.lock().unwrap().len();
    let started = Instant::now();
    inner.logout(&inner.bind(None)).await.unwrap();
    let took = started.elapsed();
    assert_eq!(
        home.lock().unwrap().has("theme"),
        json!("dark"),
        "the sign-out took {took:.1?} and waits {FLUSH_PATIENCE:?} for the change. Shown last: \
         {:?}. The homeserver took {} writes, and was asked {:#?}",
        shown.get().you,
        home.lock().unwrap().asked.len(),
        &log.lock().unwrap()[asked_before..],
    );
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

/// The file that holds `text`, below `dir`.
#[cfg(unix)]
fn file_with(dir: &std::path::Path, text: &str) -> Option<std::path::PathBuf> {
    std::fs::read_dir(dir).ok()?.flatten().find_map(|entry| {
        let path = entry.path();
        if path.is_dir() {
            return file_with(&path, text);
        }
        let content = std::fs::read(&path).ok()?;
        let found = String::from_utf8_lossy(&content).contains(text);
        found.then_some(path)
    })
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_record_the_storage_cannot_give_stays_and_is_read_later() {
    use std::os::unix::fs::PermissionsExt;

    let home = Shared::default();
    let of = home.clone();
    let (account, active, dir, _) = tests::signed_in(move |received| answer(&of, received)).await;
    known(&active).await;
    let level = |value: &str| change("levels.dm", json!(value));
    active.set_settings(level("ignore")).await.unwrap();
    drop(active);
    account.shutdown().await;
    let file = file_with(&dir, "levels.dm").expect("the record");
    let before = std::fs::read(&file).unwrap();
    let mode = |mode| std::fs::set_permissions(&file, std::fs::Permissions::from_mode(mode));

    mode(0o000).unwrap();
    let (account, active) = tests::restarted(account, &dir).await;
    known(&active).await;
    // Nothing is known of what this device goes by: nothing is said, taken
    // or written.
    assert_eq!(
        active.settings.current().account.kept,
        SettingsKept::Unknown
    );
    assert!(active.set_settings(level("notifyLoud")).await.is_err());
    tokio::time::sleep(Duration::from_secs(3)).await;
    mode(0o600).unwrap();
    assert_eq!(std::fs::read(&file).unwrap(), before);
    assert!(home.lock().unwrap().asked.is_empty());

    // It is read as soon as that works, and says what it said.
    let of = |active: &Active| {
        let account = active.settings.current().account;
        account.values.get("levels.dm").cloned()
    };
    active
        .set_settings(change("theme", json!("dark")))
        .await
        .unwrap();
    assert_eq!(of(&active), Some(json!("ignore")));
    until("written", || {
        let home = home.lock().unwrap();
        let levels = home.events.get("chat.dirac.account_settings");
        home.has("theme") == "dark"
            && levels.is_some_and(|(_, content)| content["s"]["levels.dm"]["v"] == "ignore")
    })
    .await;
    drop(active);
    account.shutdown().await;
    let (account, active) = tests::restarted(account, &dir).await;
    known(&active).await;
    assert_eq!(of(&active), Some(json!("ignore")));
    account.shutdown().await;
    drop((account, active));
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_damaged_record_is_put_aside_and_the_account_s_settings_hold() {
    use dirac_protocol::settings::{SettingsChoice, SettingsNote, SettingsPart};

    let home = Shared::default();
    let of = home.clone();
    let (mut account, mut active, dir, _) =
        tests::signed_in(move |received| answer(&of, received)).await;
    known(&active).await;
    active
        .set_settings(change("theme", json!("dark")))
        .await
        .unwrap();
    until("written", || home.lock().unwrap().has("theme") == "dark").await;
    let values = dir.join("values");
    let file = |name: &str| values.join(format!("{name}_slot.json"));
    let note = |active: &Active| {
        active
            .settings
            .shown
            .get()
            .part(SettingsPart::YouPrivate)
            .note
    };
    let cut = &br#"{"user":"@me:example.org","rec"#[..];
    let garbage = &[0xff, 0xfe, 0x00, 0x9f][..];
    for (damaged, aside) in [(garbage, "settings_damaged"), (cut, "settings_aside")] {
        until("done", || !active.settings.shown.get().you.waiting).await;
        assert_eq!(note(&active), None);
        drop(active);
        account.shutdown().await;
        std::fs::write(file("settings"), damaged).unwrap();
        (account, active) = tests::restarted(account, &dir).await;
        until("back", || value(&active, "theme") == Some(json!("dark"))).await;
        // What the user changes is taken as ever.
        let monochrome = json!(aside == "settings_damaged");
        active
            .set_settings(change("monochrome", monochrome.clone()))
            .await
            .unwrap();
        until("written", || {
            home.lock().unwrap().has("monochrome") == monochrome
        })
        .await;
        assert_eq!(std::fs::read(file(aside)).unwrap(), damaged, "it is kept");
        assert_eq!(note(&active), Some(SettingsNote::StartedOver));
        // Said until the user has seen it, also after another start.
        drop(active);
        account.shutdown().await;
        (account, active) = tests::restarted(account, &dir).await;
        assert_eq!(note(&active), Some(SettingsNote::StartedOver));
        active
            .choose_settings(ChooseSettingsParams {
                part: SettingsPart::YouPrivate,
                choice: SettingsChoice::Noted,
            })
            .await
            .unwrap();
        assert_eq!(note(&active), None);
    }
    let inner = account.inner.clone();
    drop(active);
    inner.logout(&inner.bind(None)).await.unwrap();
    for name in ["settings", "settings_aside", "settings_damaged"] {
        assert!(!file(name).exists(), "{name} goes with the account");
    }
    account.shutdown().await;
    drop((account, inner));
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_record_with_words_of_a_newer_version_is_kept_aside() {
    let home = Shared::default();
    let of = home.clone();
    let (account, active, dir, _) = tests::signed_in(move |received| answer(&of, received)).await;
    known(&active).await;
    active
        .set_settings(change("theme", json!("dark")))
        .await
        .unwrap();
    until("done", || !active.settings.shown.get().you.waiting).await;
    let host = active.settings.host.clone();
    drop(active);
    account.shutdown().await;
    let stored = host.load(&record_key("slot")).await.unwrap().unwrap();
    assert_eq!(host.load(&aside_key("slot")).await.unwrap(), None);
    let mut newer: Value = serde_json::from_str(&stored).unwrap();
    newer["record"]["note"] = json!("somethingNewer");
    let newer = newer.to_string();
    host.save(&record_key("slot"), &newer).await.unwrap();
    home.lock().unwrap().away = true;
    let (account, active) = tests::restarted(account, &dir).await;
    assert_eq!(value(&active, "theme"), Some(json!("dark")));
    active
        .set_settings(change("monochrome", json!(true)))
        .await
        .unwrap();
    assert_eq!(host.load(&aside_key("slot")).await.unwrap(), Some(newer));
    home.lock().unwrap().away = false;
    let inner = account.inner.clone();
    drop(active);
    inner.logout(&inner.bind(None)).await.unwrap();
    // It goes with the account.
    for key in [record_key("slot"), aside_key("slot")] {
        assert_eq!(host.load(&key).await.unwrap(), None);
    }
    account.shutdown().await;
    drop((account, inner));
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn what_this_device_goes_by_shows_until_the_user_is_asked() {
    use dirac_protocol::settings::{OfferedSetting, SettingsChoice, SettingsPart, SettingsState};

    let home = Shared::default();
    let of = home.clone();
    let (mut account, mut active, dir, _) =
        tests::signed_in(move |received| answer(&of, received)).await;
    known(&active).await;
    let mine = OfferSettingsParams {
        part: SettingsPart::You,
        values: vec![OfferedSetting {
            key: "theme".to_owned(),
            value: json!("dark"),
            chosen: true,
            age: None,
        }],
        later: false,
    };
    active.offer_settings(mine).await.unwrap();
    until("written", || home.lock().unwrap().has("theme") == "dark").await;
    for _ in 0..5 {
        until("done", || !active.settings.shown.get().you.waiting).await;
        drop(active);
        account.shutdown().await;
        // Another device gave its settings a moment later, and they stand.
        let other = json!({
            "v": 1, "set": doc::set_name(doc::now() + 1000),
            "s": { "messageLayout": { "v": "compact", "t": 0 } },
        });
        home.lock().unwrap().put(PREFERENCES, other);
        (account, active) = tests::restarted(account, &dir).await;
        let mut shown = active.settings.shown.subscribe_reset();
        let asked = async {
            while let Some(now) = shown.next().await {
                if now.you.state == SettingsState::Undecided {
                    return now.you;
                }
                assert!(now.you.state == SettingsState::Together);
                assert_eq!(now.you.values.get("theme"), Some(&json!("dark")));
            }
            unreachable!("the settings are there as long as the account");
        };
        let asked = tokio::time::timeout(Duration::from_secs(30), asked).await;
        assert_eq!(asked.unwrap().differs, ["theme"]);
        // The user keeps the account's, chooses the theme again, and it goes on.
        let (part, choice) = (SettingsPart::You, SettingsChoice::Together);
        active
            .choose_settings(ChooseSettingsParams { part, choice })
            .await
            .unwrap();
        active
            .set_settings(change("theme", json!("dark")))
            .await
            .unwrap();
        until("written", || home.lock().unwrap().has("theme") == "dark").await;
    }
    account.shutdown().await;
    drop((account, active));
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_private_choice_is_encrypted_and_read_again() {
    const PRIVATE: &str = "chat.dirac.private";
    let home = Shared::default();
    let of = home.clone();
    let (account, active, dir, log) = tests::signed_in(move |received| answer(&of, received)).await;
    known(&active).await;
    let private = |active: &Active| active.settings.current().account_private;
    active
        .set_settings(change("activity", json!(false)))
        .await
        .unwrap();
    active
        .set_settings(change("keyword:kettle", json!(true)))
        .await
        .unwrap();
    let event = |home: &Shared| {
        let home = home.lock().unwrap();
        home.events.get(PRIVATE).map(|(_, content)| content.clone())
    };
    let so_far = || format!("{:?}\n{}", private(&active), log.lock().unwrap().join("\n"));
    until_or_say("written", || event(&home).is_some(), so_far).await;
    until("done", || !private(&active).waiting).await;
    let written = event(&home).unwrap();
    let text = written.to_string();
    assert!(
        !text.contains("activity") && !text.contains("kettle"),
        "{text}"
    );
    assert_eq!(home.lock().unwrap().events.get(PREFERENCES), None);
    // It comes back with the sync and changes nothing.
    tokio::time::sleep(Duration::from_secs(1)).await;
    let now = private(&active);
    assert_eq!((now.locked, now.waiting, now.careful), (None, false, false));
    assert_eq!(now.values["activity"], json!(false));

    // The next start reads it without anything kept beside the session.
    let host = active.settings.host.clone();
    drop(active);
    account.shutdown().await;
    host.remove(&record_key("slot")).await.unwrap();
    let (account, active) = tests::restarted(account, &dir).await;
    until("read", || {
        private(&active).values.get("activity") == Some(&json!(false))
    })
    .await;
    assert_eq!(active.settings.current().keywords, ["kettle"]);

    // Another account's event, and one put together by the homeserver, say
    // nothing and take nothing.
    let identity = written["key"].as_str().unwrap().to_owned();
    for forged in [
        json!({ "v": 1, "key": identity, "nonce": written["nonce"], "data": "AAAA" }),
        json!({ "v": 1, "account": { "activity": { "v": true, "t": 9 } } }),
    ] {
        home.lock().unwrap().put(PRIVATE, forged);
        until("noticed", || {
            private(&active).locked == Some(SettingsLock::Damaged)
        })
        .await;
        assert_eq!(private(&active).values["activity"], json!(false));
        home.lock().unwrap().put(PRIVATE, written.clone());
        until("well again", || private(&active).locked.is_none()).await;
    }
    assert_eq!(home.lock().unwrap().asked.len(), 1);
    let log = log.lock().unwrap().clone();
    assert!(
        !log.iter()
            .any(|line| line.contains("kettle") || line.contains("/v3/sync"))
    );
    account.shutdown().await;
    drop((account, active));
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn previews_in_encrypted_rooms_are_on_by_a_yes_that_can_be_read_now() {
    const PRIVATE: &str = "chat.dirac.private";
    let home = Shared::default();
    let of = home.clone();
    let (account, active, dir, _) = tests::signed_in(move |received| answer(&of, received)).await;
    known(&active).await;
    let choose = async |active: &Active, on: bool| {
        let change = change("encryptedPreviews", json!(on));
        active.set_settings(change).await.unwrap();
    };
    let says_yes = |active: &Active| {
        let private = active.settings.current().account_private;
        private.values.get("encryptedPreviews") == Some(&json!(true))
    };
    let previews = active.settings.encrypted_previews();
    assert!(!previews.are_on(), "nobody chose");
    choose(&active, true).await;
    until("on", || previews.are_on()).await;
    choose(&active, false).await;
    assert!(!previews.are_on());
    choose(&active, true).await;
    until("written", || {
        home.lock().unwrap().events.contains_key(PRIVATE)
            && !active.settings.current().account_private.waiting
    })
    .await;
    // What was written comes back with the sync, and is unread for a moment.
    until("still on", || previews.are_on()).await;

    // A sync brought something that is not read yet, or cannot be.
    active.settings.arriving.fetch_add(1, SeqCst);
    assert!(!previews.are_on());
    active.settings.arriving.fetch_sub(1, SeqCst);
    until("on once it is read", || previews.are_on()).await;
    let written = home.lock().unwrap().events[PRIVATE].1.clone();
    let mut other = written.clone();
    other["data"] = json!("AAAA");
    home.lock().unwrap().put(PRIVATE, other);
    until("off", || !previews.are_on()).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(!previews.are_on() && says_yes(&active));
    home.lock().unwrap().put(PRIVATE, written);
    until("on again", || previews.are_on()).await;

    // After a start it is asked again only once the homeserver has answered.
    drop(active);
    home.lock().unwrap().away = true;
    let (account, active) = tests::restarted(account, &dir).await;
    let previews = active.settings.encrypted_previews();
    until("read what was kept here", || says_yes(&active)).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(!previews.are_on());
    home.lock().unwrap().away = false;
    until("on after the start", || previews.are_on()).await;
    account.shutdown().await;
    drop((account, active));
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_change_of_trust_does_not_stop_a_write_under_way() {
    let home = Shared::default();
    let of = home.clone();
    let (account, active, dir, _) = tests::signed_in(move |received| answer(&of, received)).await;
    known(&active).await;
    let waiting = || active.settings.current().account_private.waiting;
    let mut show = false;
    // The change comes at every moment of the first milliseconds of a write.
    for step in 0..150 {
        active
            .set_settings(change("activity", json!(show)))
            .await
            .unwrap();
        show = !show;
        let trusted = async {
            tokio::time::sleep(Duration::from_micros(step % 50 * 100)).await;
            active.served_own_keys_answers.set(1_000_000 + step);
        };
        tokio::join!(active.settings.flush(), trusted);
        let which = || format!("change {step}");
        until_or_say("written", || !waiting(), which).await;
    }
    assert_eq!(home.lock().unwrap().asked.len(), 150);
    // Nor what else needs the keys.
    let encryption = active.client.encryption();
    let key = encryption.app_data_key("chat.dirac.private", seal::VERSION);
    let key = tokio::time::timeout(Duration::from_secs(5), key).await;
    let key = key.expect("nobody keeps it").unwrap();
    assert!(key.expect("there is an identity").is_ok());
    account.shutdown().await;
    drop((account, active));
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_private_choice_waits_here_for_an_identity() {
    const PRIVATE: &str = "chat.dirac.private";
    let home = Shared::default();
    home.lock().unwrap().without_keys = true;
    let of = home.clone();
    let (account, active, dir, _) = tests::signed_in(move |received| answer(&of, received)).await;
    known(&active).await;
    active
        .set_settings(change("activity", json!(false)))
        .await
        .unwrap();
    let private = |active: &Active| active.settings.current().account_private;
    until("said why", || private(&active).locked.is_some()).await;
    assert_eq!(private(&active).values["activity"], json!(false));
    tokio::time::sleep(Duration::from_secs(4)).await;
    assert!(private(&active).waiting);
    assert_eq!(home.lock().unwrap().events.get(PRIVATE), None);

    home.lock().unwrap().without_keys = false;
    {
        let _resetting = active.resetting.lock().await;
        let encryption = active.client.encryption();
        encryption.bootstrap_cross_signing(None).await.unwrap();
    }
    until("written", || {
        home.lock().unwrap().events.contains_key(PRIVATE)
    })
    .await;
    until("done", || !private(&active).waiting).await;
    assert_eq!(private(&active).locked, None);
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
