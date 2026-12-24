use std::sync::atomic::AtomicU64;

use serde_json::json;

use super::*;

const T0: u64 = 1_800_000_000_000;
/// When these devices' version was built.
const BUILT: u64 = T0 - 90 * DAY;

fn change(key: &str, value: Value) -> SettingChange {
    SettingChange {
        key: key.to_owned(),
        value,
        age: 0,
    }
}

fn offered(key: &str, value: Value, chosen: bool) -> OfferedSetting {
    OfferedSetting {
        key: key.to_owned(),
        value,
        chosen,
        age: None,
    }
}

/// The homeserver's side of one account: the events, and how often each was
/// written.
#[derive(Default)]
struct Server {
    events: BTreeMap<Kind, String>,
    writes: usize,
}

fn print(content: &str) -> u64 {
    content.bytes().fold(7u64, |print, byte| {
        print.wrapping_mul(31).wrapping_add(byte.into())
    }) | 1
}

/// One device, with the time it lives in.
struct Phone {
    keeper: Keeper,
    /// How far its clock is off, in milliseconds.
    off: i64,
    /// Of a clock from before the version was built (`doc::time`).
    first: AtomicU64,
}

impl Phone {
    fn new() -> Self {
        Self::with(Record::default(), 0)
    }

    fn with(record: Record, off: i64) -> Self {
        let first = AtomicU64::new(u64::MAX);
        let now = doc::time(T0.saturating_add_signed(off), BUILT, &first);
        Self {
            keeper: Keeper::new(record, now, || 0),
            off,
            first,
        }
    }

    fn clock(&self, now: u64) -> u64 {
        doc::time(now.saturating_add_signed(self.off), BUILT, &self.first)
    }

    /// The process ends and starts again.
    fn restart(self, now: u64) -> Self {
        let kept = serde_json::to_string(self.keeper.record()).unwrap();
        let (record, whole) = Record::read(serde_json::from_str(&kept).unwrap());
        assert!(whole);
        Self {
            keeper: Keeper::new(record, self.clock(now), || 0),
            ..self
        }
    }

    /// A sync brings what the homeserver has.
    fn sync(&mut self, server: &Server, now: u64) {
        let now = self.clock(now);
        self.hear(server, now);
        self.keeper.answered(now);
    }

    /// What the homeserver has, encrypted or not: this device has the key.
    fn hear(&mut self, server: &Server, now: u64) {
        for (kind, content) in &server.events {
            let read = Doc::read(*kind, content, now);
            self.keeper.arrived(*kind, read, print(content), now);
        }
    }

    fn due(&mut self, now: u64) -> Option<u64> {
        let clock = self.clock(now);
        self.keeper
            .due(clock)
            .map(|(at, _)| at.saturating_sub(clock))
    }

    /// Writes what is due at `now`.
    fn run(&mut self, server: &mut Server, now: u64) {
        let clock = self.clock(now);
        while let Some((at, kind)) = self.keeper.due(clock)
            && at <= clock
        {
            let doc = self.keeper.write(kind, clock);
            let content = doc.content(kind).unwrap().to_string();
            self.keeper.written(kind, doc, Ok(print(&content)), clock);
            server.events.insert(kind, content);
            server.writes += 1;
        }
    }

    fn set(&mut self, key: &str, value: Value, now: u64) {
        let now = self.clock(now);
        self.keeper.set(&[change(key, value)], false, now).unwrap();
    }

    fn value(&self, key: &str) -> Option<Value> {
        let part = dirac_protocol::settings::part_of(key).unwrap();
        self.keeper.shown().part(part).values.get(key).cloned()
    }

    fn state(&self, part: SettingsPart) -> SettingsState {
        self.keeper.shown().part(part).state
    }

    fn offer(&mut self, values: &[OfferedSetting], now: u64) -> OfferOutcome {
        self.keeper
            .offer(SettingsPart::Account, values, false, now)
            .unwrap()
            .outcome
    }
}

/// Everyone syncs and writes until nobody has anything to write within a
/// minute; says how long that took.
fn calm(server: &mut Server, devices: &mut [&mut Phone], from: u64) -> u64 {
    let mut now = from;
    for _ in 0..200 {
        for device in devices.iter_mut() {
            device.sync(server, now);
            device.run(server, now);
        }
        if devices
            .iter_mut()
            .all(|device| device.due(now).is_none_or(|wait| wait > MINUTE))
        {
            for device in devices.iter_mut() {
                device.sync(server, now);
            }
            return now;
        }
        now += SECOND;
    }
    panic!("the devices never came to rest: {} writes", server.writes);
}

#[test]
fn a_change_is_written_once_two_seconds_after_the_last() {
    let mut server = Server::default();
    let mut device = Phone::new();
    device.set("theme", json!("dark"), T0);
    assert_eq!(
        device.due(T0),
        None,
        "what the account has is not known yet"
    );
    device.sync(&server, T0);
    assert_eq!(device.due(T0), Some(2 * SECOND));
    device.set("monochrome", json!(true), T0 + SECOND);
    assert_eq!(device.due(T0 + SECOND), Some(2 * SECOND));
    device.run(&mut server, T0 + 3 * SECOND);
    assert_eq!(server.writes, 1);
    let content: Value = serde_json::from_str(&server.events[&Kind::Preferences]).unwrap();
    assert_eq!(
        content,
        json!({ "v": 1, "s": {
            "theme": { "v": "dark", "t": T0 },
            "monochrome": { "v": true, "t": T0 + SECOND },
        } })
    );
    // Its own write comes back, the same again is chosen, it starts again.
    device.sync(&server, T0 + 4 * SECOND);
    device.set("theme", json!("dark"), T0 + 5 * SECOND);
    let mut device = device.restart(T0 + MINUTE);
    device.sync(&server, T0 + MINUTE);
    assert_eq!(device.due(T0 + MINUTE), None);
    assert_eq!(server.writes, 1);
}

#[test]
fn an_untouched_device_writes_nothing_and_takes_what_there_is() {
    let mut server = Server::default();
    let (mut a, mut b) = (Phone::new(), Phone::new());
    calm(&mut server, &mut [&mut a, &mut b], T0);
    assert_eq!(server.writes, 0);
    assert_eq!(a.keeper.shown().you.kept, SettingsKept::Nothing);
    a.set("theme", json!("dark"), T0);
    calm(&mut server, &mut [&mut a, &mut b], T0);
    assert_eq!(b.value("theme"), Some(json!("dark")));
    assert_eq!(b.keeper.shown().you.kept, SettingsKept::Something);
    assert_eq!(server.writes, 1);
}

#[test]
fn changes_made_apart_both_stay_and_of_one_the_later() {
    let mut server = Server::default();
    let (mut a, mut b, mut c) = (Phone::new(), Phone::new(), Phone::new());
    calm(&mut server, &mut [&mut a, &mut b, &mut c], T0);
    // Offline, in an order of their own.
    a.set("theme", json!("dark"), T0 + MINUTE);
    b.set("theme", json!("light"), T0 + 2 * MINUTE);
    b.set("monochrome", json!(true), T0 + 2 * MINUTE);
    a.set("markdown", json!(false), T0 + 3 * MINUTE);
    calm(&mut server, &mut [&mut b, &mut a, &mut c], T0 + 4 * MINUTE);
    for device in [&a, &b, &c] {
        assert_eq!(device.value("theme"), Some(json!("light")));
        assert_eq!(device.value("monochrome"), Some(json!(true)));
        assert_eq!(device.value("markdown"), Some(json!(false)));
    }
    assert!(server.writes <= 3, "{} writes", server.writes);
}

#[test]
fn a_write_that_another_replaced_is_put_back_once() {
    let mut server = Server::default();
    let (mut a, mut b) = (Phone::new(), Phone::new());
    calm(&mut server, &mut [&mut a, &mut b], T0);
    // Both write in the same second; B's replaces A's.
    a.set("theme", json!("dark"), T0);
    b.set("monochrome", json!(true), T0);
    a.run(&mut server, T0 + 2 * SECOND);
    b.run(&mut server, T0 + 2 * SECOND);
    assert!(!server.events[&Kind::Preferences].contains("dark"));
    calm(&mut server, &mut [&mut a, &mut b], T0 + 3 * SECOND);
    assert_eq!(server.writes, 3);
    assert_eq!(b.value("theme"), Some(json!("dark")));
    assert_eq!(a.value("monochrome"), Some(json!(true)));
}

#[test]
fn clocks_that_are_wrong_do_not_stop_a_change() {
    let mut server = Server::default();
    // One is an hour ahead, one thinks it is 1970.
    let mut ahead = Phone::with(Record::default(), HOUR as i64);
    let mut old = Phone::with(Record::default(), -(T0 as i64) + 5000);
    ahead.set("theme", json!("dark"), T0);
    calm(&mut server, &mut [&mut ahead, &mut old], T0);
    for (at, value) in [(1, "light"), (2, "system"), (3, "dark")] {
        old.set("theme", json!(value), T0 + at * MINUTE);
        calm(&mut server, &mut [&mut old, &mut ahead], T0 + at * MINUTE);
        assert_eq!(ahead.value("theme"), Some(json!(value)));
        assert_eq!(old.value("theme"), Some(json!(value)));
    }
}

#[test]
fn an_older_state_or_none_takes_nothing_from_a_device_that_knows_better() {
    let mut server = Server::default();
    let mut device = Phone::new();
    device.set("theme", json!("light"), T0);
    calm(&mut server, &mut [&mut device], T0);
    let old = server.events.clone();
    device.set("theme", json!("dark"), T0 + MINUTE);
    calm(&mut server, &mut [&mut device], T0 + MINUTE);
    assert_eq!(server.writes, 2);

    // A homeserver that puts the old state back, again and again, for three
    // days, and one that says there is nothing.
    for replay in [old, BTreeMap::from([(Kind::Preferences, "{}".to_owned())])] {
        let mut writes = Vec::new();
        for minute in 0..3 * 24 * 60 {
            let now = T0 + DAY + minute * MINUTE;
            server.events = replay.clone();
            let before = server.writes;
            device.sync(&server, now);
            assert_eq!(device.value("theme"), Some(json!("dark")));
            device.run(&mut server, now);
            if server.writes > before {
                writes.push(minute);
            }
        }
        assert!((1..=4).contains(&writes.len()), "{writes:?}");
    }
}

#[test]
fn what_is_put_back_again_and_again_is_so_ever_more_rarely() {
    let mut server = Server::default();
    let mut device = Phone::new();
    device.set("theme", json!("dark"), T0);
    calm(&mut server, &mut [&mut device], T0);
    // Something else each time, so that each is a loss of its own.
    let mut minutes = Vec::new();
    for minute in 0..24 * 60 {
        let now = T0 + DAY + minute * MINUTE;
        let content = json!({ "v": 1, "s": { "monochrome": { "v": true, "t": minute } } });
        server.events.insert(Kind::Preferences, content.to_string());
        let before = server.writes;
        device.sync(&server, now);
        device.run(&mut server, now);
        if server.writes > before {
            minutes.push(minute);
        }
    }
    let apart: Vec<u64> = minutes.windows(2).map(|pair| pair[1] - pair[0]).collect();
    assert!(
        apart[0] >= 10 && apart.windows(2).all(|pair| pair[1] >= pair[0]),
        "{apart:?}"
    );
    assert!(minutes.len() <= 9, "{minutes:?}");
    // A change by the user is written as ever.
    let now = T0 + 2 * DAY;
    device.set("theme", json!("light"), now);
    assert_eq!(device.due(now), Some(2 * SECOND));
}

#[test]
fn a_write_that_fails_is_tried_again_ever_later() {
    let mut server = Server::default();
    let mut device = Phone::new();
    device.set("theme", json!("dark"), T0);
    device.sync(&server, T0);
    let mut now = T0 + 2 * SECOND;
    let mut waits = Vec::new();
    for _ in 0..12 {
        let (_, kind) = device.keeper.due(now).unwrap();
        let doc = device.keeper.write(kind, now);
        assert_eq!(device.keeper.due(now), None, "one at a time");
        device
            .keeper
            .written(kind, doc, Err(Failure::ForNow { wait: None }), now);
        let wait = device.due(now).unwrap();
        waits.push(wait / SECOND);
        now += wait;
        assert_eq!(device.value("theme"), Some(json!("dark")));
        assert!(device.keeper.shown().you.waiting);
    }
    assert_eq!(
        waits,
        [5, 10, 20, 40, 80, 160, 320, 640, 1280, 2560, 3600, 3600]
    );
    // The homeserver names its own time, which holds when the network
    // comes back.
    let doc = device.keeper.write(Kind::Preferences, now);
    let wait = Some(2 * HOUR);
    device
        .keeper
        .written(Kind::Preferences, doc, Err(Failure::ForNow { wait }), now);
    assert_eq!(device.due(now), Some(2 * HOUR));
    device.keeper.reached();
    assert_eq!(device.due(now), Some(2 * HOUR), "it asked for that");
    device.run(&mut server, now + 2 * HOUR);
    assert_eq!(server.writes, 1);
    assert!(!device.keeper.shown().you.waiting);
}

#[test]
fn a_write_that_is_refused_waits_for_a_change_or_a_start() {
    let mut server = Server::default();
    let mut device = Phone::new();
    device.set("theme", json!("dark"), T0);
    device.sync(&server, T0);
    let doc = device.keeper.write(Kind::Preferences, T0);
    device
        .keeper
        .written(Kind::Preferences, doc, Err(Failure::Refused), T0);
    assert_eq!(device.due(T0), None);
    assert_eq!(
        device.keeper.shown().you.problem,
        Some(SettingsProblem::Refused)
    );
    assert_eq!(device.value("theme"), Some(json!("dark")));
    let mut again = device.restart(T0 + HOUR);
    assert_eq!(again.keeper.shown().you.problem, None);
    again.sync(&server, T0 + HOUR);
    again.run(&mut server, T0 + HOUR);
    assert_eq!(server.writes, 1);
}

#[test]
fn a_change_made_while_a_write_is_under_way_is_written_too() {
    let mut server = Server::default();
    let mut device = Phone::new();
    device.set("theme", json!("dark"), T0);
    device.sync(&server, T0);
    let now = T0 + 2 * SECOND;
    let doc = device.keeper.write(Kind::Preferences, now);
    device.set("theme", json!("light"), now + 100);
    let content = doc.content(Kind::Preferences).unwrap().to_string();
    device
        .keeper
        .written(Kind::Preferences, doc, Ok(print(&content)), now + 200);
    server.events.insert(Kind::Preferences, content);
    // The answer to the first write does not undo the second change.
    device.sync(&server, now + 300);
    assert_eq!(device.value("theme"), Some(json!("light")));
    calm(&mut server, &mut [&mut device], now + 400);
    assert!(server.events[&Kind::Preferences].contains("light"));
}

#[test]
fn a_change_survives_a_restart_and_waits_for_the_first_sync() {
    let mut server = Server::default();
    let mut device = Phone::new();
    device.sync(&server, T0);
    device.set("levels.dm", json!("ignore"), T0);
    let mut device = device.restart(T0 + SECOND);
    assert_eq!(device.value("levels.dm"), Some(json!("ignore")));
    assert_eq!(device.due(T0 + HOUR), None);
    device.sync(&server, T0 + HOUR);
    device.run(&mut server, T0 + HOUR);
    assert_eq!(server.writes, 1);
}

#[test]
fn an_event_that_cannot_be_read_is_left_alone_until_the_user_says_so() {
    let mut server = Server::default();
    let mut device = Phone::new();
    device.set("theme", json!("dark"), T0);
    calm(&mut server, &mut [&mut device], T0);
    server
        .events
        .insert(Kind::Preferences, json!({ "v": 99, "s": {} }).to_string());
    device.set("monochrome", json!(true), T0 + HOUR);
    device.sync(&server, T0 + HOUR);
    let shown = device.keeper.shown().you;
    assert_eq!(shown.locked, Some(SettingsLock::NewerDirac));
    assert!(shown.waiting);
    assert_eq!(shown.values["theme"], json!("dark"));
    assert_eq!(device.due(T0 + 2 * DAY), None);
    assert!(device.keeper.shown().you.waiting);
    device
        .keeper
        .choose(SettingsPart::You, SettingsChoice::Overwrite, T0 + 2 * DAY);
    device.run(&mut server, T0 + 2 * DAY);
    assert_eq!(server.writes, 2);
    device.sync(&server, T0 + 2 * DAY);
    assert_eq!(device.keeper.shown().you.locked, None);
    assert!(server.events[&Kind::Preferences].contains("monochrome"));
}

#[test]
fn a_setting_of_a_newer_version_stays_in_the_account() {
    let mut server = Server::default();
    let content = json!({ "v": 1, "later": true, "s": { "wallpaper": { "v": 5, "t": 5 } } });
    server.events.insert(Kind::Preferences, content.to_string());
    let mut device = Phone::new();
    device.set("theme", json!("dark"), T0);
    calm(&mut server, &mut [&mut device], T0);
    let content: Value = serde_json::from_str(&server.events[&Kind::Preferences]).unwrap();
    assert_eq!(content["later"], json!(true));
    assert_eq!(content["s"]["wallpaper"], json!({ "v": 5, "t": 5 }));
    assert!(!device.keeper.shown().you.values.contains_key("wallpaper"));
}

#[test]
fn more_than_fits_stays_here_and_is_told() {
    let server = Server::default();
    let mut device = Phone::new();
    device.sync(&server, T0);
    let words: Vec<_> = (0..=doc::MAX_KEYWORDS)
        .map(|at| change(&format!("{KEYWORD}{at}"), json!(true)))
        .collect();
    device.keeper.set(&words, false, T0).unwrap();
    let shown = device.keeper.shown();
    assert_eq!(
        shown.account_private.problem,
        Some(SettingsProblem::TooLarge)
    );
    assert_eq!(shown.keywords.len(), doc::MAX_KEYWORDS + 1);
}

#[test]
fn servers_added_at_once_both_stay_in_the_order_they_were_added() {
    let mut server = Server::default();
    let (mut one, mut two) = (Phone::new(), Phone::new());
    one.keeper.key(Ok(()));
    two.keeper.key(Ok(()));
    calm(&mut server, &mut [&mut one, &mut two], T0);
    one.set("exploreServer:one.example", json!(true), T0 + 20);
    two.set("exploreServer:two.example", json!(true), T0 + 10);
    two.set("exploreServer:three.example", json!(true), T0 + 30);
    calm(&mut server, &mut [&mut one, &mut two], T0 + SECOND);
    let all = ["two.example", "one.example", "three.example"];
    assert_eq!(one.keeper.shown().explore_servers, all);
    assert_eq!(two.keeper.shown().explore_servers, all);

    // One is taken away, and later added again: it goes to the end.
    one.set("exploreServer:two.example", Value::Null, T0 + MINUTE);
    calm(&mut server, &mut [&mut one, &mut two], T0 + MINUTE);
    assert_eq!(two.keeper.shown().explore_servers, all[1..]);
    two.set("exploreServer:two.example", json!(true), T0 + 2 * MINUTE);
    calm(&mut server, &mut [&mut one, &mut two], T0 + 2 * MINUTE);
    let last = ["one.example", "three.example", "two.example"];
    assert_eq!(one.keeper.shown().explore_servers, last);
}

#[test]
fn a_list_that_is_given_keeps_its_order_and_says_no_times() {
    let mut server = Server::default();
    let mut device = Phone::new();
    device.keeper.key(Ok(()));
    device.sync(&server, T0);
    let names = ["two.example", "one.example", "three.example"];
    let mut values = vec![offered("showDeleted", json!(true), true)];
    values.extend(names.map(|name| offered(&format!("{EXPLORE_SERVER}{name}"), json!(true), true)));
    let answer = device
        .keeper
        .offer(SettingsPart::YouPrivate, &values, false, T0);
    assert_eq!(answer.unwrap().outcome, OfferOutcome::Given);
    assert_eq!(device.keeper.shown().explore_servers, names);
    device.set("exploreServer:four.example", json!(true), T0 + SECOND);
    calm(&mut server, &mut [&mut device], T0 + SECOND);

    let content: Value = serde_json::from_str(&server.events[&Kind::Private]).unwrap();
    assert_eq!(content["you"]["showDeleted"]["t"], json!(0));
    for name in names {
        let time = content["you"][format!("{EXPLORE_SERVER}{name}")]["t"].as_u64();
        assert!(time.unwrap() < 10);
    }
    let mut other = Phone::new();
    other.sync(&server, T0 + MINUTE);
    let all = [
        "two.example",
        "one.example",
        "three.example",
        "four.example",
    ];
    assert_eq!(other.keeper.shown().explore_servers, all);
}

#[test]
fn more_servers_than_an_account_keeps_are_told() {
    let server = Server::default();
    let mut device = Phone::new();
    device.sync(&server, T0);
    let add = |at: usize| change(&format!("{EXPLORE_SERVER}s{at}.example"), json!(true));
    let most: Vec<_> = (0..doc::MAX_SERVERS).map(add).collect();
    device.keeper.set(&most, false, T0).unwrap();
    assert_eq!(device.keeper.shown().you_private.problem, None);
    device
        .keeper
        .set(&[add(doc::MAX_SERVERS)], false, T0)
        .unwrap();
    let shown = device.keeper.shown();
    assert_eq!(shown.you_private.problem, Some(SettingsProblem::TooLarge));
    assert_eq!(shown.explore_servers.len(), doc::MAX_SERVERS + 1);
}

#[test]
fn what_is_no_setting_is_refused_whole() {
    let mut device = Phone::new();
    let bad = [
        change("wallpaper", json!(1)),
        change("keyword:", json!(true)),
        change("keyword:tea", json!("yes")),
        change("exploreServer:no name", json!(true)),
        change("exploreServer:one.example", json!(1)),
        change("dateFormat", json!("x".repeat(201))),
        change("zoom", json!(1.5)),
        change("compress.lossy", json!({ "askAbove": 1.5 })),
    ];
    for bad in bad {
        let good = change("theme", json!("dark"));
        assert!(device.keeper.set(&[good, bad], false, T0).is_err());
        assert_eq!(device.value("theme"), None);
    }
    let wrong = [offered("activity", json!(true), true)];
    assert!(
        device
            .keeper
            .offer(SettingsPart::Account, &wrong, false, T0)
            .is_err()
    );
}

#[test]
fn the_first_device_gives_the_account_what_was_chosen() {
    let mut server = Server::default();
    let mut device = Phone::new();
    let values = [
        offered("levels.dm", json!("ignore"), true),
        offered("levels.room", json!("showUnread"), false),
    ];
    // The page keeps them until it can be said what the account has.
    assert_eq!(device.offer(&values, T0), OfferOutcome::Waits);
    assert_eq!(device.value("levels.dm"), None);
    let mut device = device.restart(T0);
    device.sync(&server, T0);
    assert_eq!(device.offer(&values, T0), OfferOutcome::Given);
    assert_eq!(device.value("levels.dm"), Some(json!("ignore")));
    calm(&mut server, &mut [&mut device], T0);
    assert_eq!(device.state(SettingsPart::Account), SettingsState::Together);
    let content: Value = serde_json::from_str(&server.events[&Kind::Account]).unwrap();
    assert_eq!(
        content["s"],
        json!({ "levels.dm": { "v": "ignore", "t": 0 } })
    );
    assert!(content["set"].is_string());
    assert_eq!(server.writes, 1);
}

#[test]
fn a_second_device_joins_where_it_is_equal_or_chose_nothing_and_is_told_what_differs_otherwise() {
    let mut server = Server::default();
    let mut first = Phone::new();
    first.sync(&server, T0);
    first.offer(&[offered("levels.dm", json!("ignore"), true)], T0);
    calm(&mut server, &mut [&mut first], T0);

    let mut equal = Phone::new();
    equal.sync(&server, T0);
    let same = [
        offered("levels.dm", json!("ignore"), true),
        offered("whoIsOnline", json!(true), false),
    ];
    assert_eq!(equal.offer(&same, T0), OfferOutcome::Joined);

    let mut untouched = Phone::new();
    untouched.sync(&server, T0);
    let defaults = [offered("levels.dm", json!("notifyLoud"), false)];
    assert_eq!(untouched.offer(&defaults, T0), OfferOutcome::Joined);
    assert_eq!(untouched.value("levels.dm"), Some(json!("ignore")));

    let mut other = Phone::new();
    other.sync(&server, T0);
    let values = [
        offered("levels.dm", json!("notifyLoud"), false),
        offered("whoIsOnline", json!(false), true),
    ];
    let answer = other
        .keeper
        .offer(SettingsPart::Account, &values, false, T0)
        .unwrap();
    assert_eq!(answer.outcome, OfferOutcome::Differs);
    assert_eq!(answer.differs, ["levels.dm", "whoIsOnline"]);
    // What it offered is the page's to keep: here the account's go on.
    assert_eq!(other.state(SettingsPart::Account), SettingsState::Together);
    assert_eq!(other.value("levels.dm"), Some(json!("ignore")));
    first.set("levels.atRoom", json!("disable"), T0 + MINUTE);
    calm(
        &mut server,
        &mut [&mut first, &mut equal, &mut untouched, &mut other],
        T0 + MINUTE,
    );
    assert_eq!(server.writes, 2, "only the first device's");
    assert_eq!(first.value("whoIsOnline"), None);
    assert_eq!(equal.value("levels.atRoom"), Some(json!("disable")));
}

/// Two devices that gave the account other levels in the same moment: the
/// second one's stand, and the first is asked.
fn undecided(server: &mut Server) -> (Phone, Phone) {
    let (mut a, mut b) = (Phone::new(), Phone::new());
    a.sync(server, T0);
    b.sync(server, T0);
    a.offer(&[offered("levels.dm", json!("ignore"), true)], T0);
    b.offer(&[offered("levels.room", json!("ignore"), true)], T0);
    a.run(server, T0 + 2 * SECOND);
    b.run(server, T0 + 2 * SECOND + 1);
    calm(server, &mut [&mut a, &mut b], T0 + 3 * SECOND);
    assert_eq!(a.state(SettingsPart::Account), SettingsState::Undecided);
    (a, b)
}

#[test]
fn the_backends_own_question_ends_with_the_users_choice() {
    let part = SettingsPart::Account;
    for choice in [SettingsChoice::Together, SettingsChoice::Apart] {
        let mut server = Server::default();
        let (mut a, mut b) = undecided(&mut server);
        // Its changes stay here until then.
        a.set("levels.atRoom", json!("disable"), T0 + MINUTE);
        let mut a = a.restart(T0 + MINUTE);
        calm(&mut server, &mut [&mut a, &mut b], T0 + MINUTE);
        assert_eq!(a.state(part), SettingsState::Undecided);
        assert_eq!(a.value("levels.atRoom"), Some(json!("disable")));
        // What it goes by for itself, the page keeps.
        a.keeper.choose(part, choice, T0 + HOUR);
        assert_eq!(a.state(part), SettingsState::Together);
        assert_eq!(a.value("levels.dm"), None);
        assert_eq!(a.value("levels.room"), Some(json!("ignore")));
        assert_eq!(a.due(T0 + HOUR), None);
        assert_eq!(server.writes, 2);
    }
}

#[test]
fn two_devices_that_give_at_the_same_moment_do_not_mix_their_settings() {
    let mut server = Server::default();
    let (mut a, mut b) = (Phone::new(), Phone::new());
    a.sync(&server, T0);
    b.sync(&server, T0);
    // They differ in different settings: a merge would change both.
    a.offer(&[offered("levels.dm", json!("ignore"), true)], T0);
    b.offer(&[offered("levels.room", json!("ignore"), true)], T0);
    a.run(&mut server, T0 + 2 * SECOND);
    b.sync(&server, T0 + 2 * SECOND);
    b.run(&mut server, T0 + 2 * SECOND);
    assert_eq!(b.state(SettingsPart::Account), SettingsState::Undecided);
    assert_eq!(server.writes, 1);
    assert_eq!(b.value("levels.room"), Some(json!("ignore")));

    // And where both had already sent: the later one stands, and the first
    // keeps its screen.
    let mut server = Server::default();
    let (mut a, mut b) = (Phone::new(), Phone::new());
    a.sync(&server, T0);
    b.sync(&server, T0);
    a.offer(&[offered("levels.dm", json!("ignore"), true)], T0);
    b.offer(&[offered("levels.room", json!("ignore"), true)], T0);
    a.run(&mut server, T0 + 2 * SECOND);
    let first = Server {
        events: server.events.clone(),
        writes: 0,
    };
    b.run(&mut server, T0 + 2 * SECOND + 1);
    // B hears of A's event before its own.
    b.sync(&first, T0 + 3 * SECOND);
    b.sync(&server, T0 + 3 * SECOND);
    calm(&mut server, &mut [&mut a, &mut b], T0 + 3 * SECOND);
    assert_eq!(server.writes, 2);
    assert_eq!(a.state(SettingsPart::Account), SettingsState::Undecided);
    assert_eq!(b.state(SettingsPart::Account), SettingsState::Together);
    assert_eq!(
        (a.value("levels.dm"), a.value("levels.room")),
        (Some(json!("ignore")), None)
    );
    assert_eq!(
        (b.value("levels.dm"), b.value("levels.room")),
        (None, Some(json!("ignore")))
    );

    // Two that gave the same agree without a question.
    let mut server = Server::default();
    let (mut a, mut b) = (Phone::new(), Phone::new());
    for device in [&mut a, &mut b] {
        device.sync(&server, T0);
        device.offer(&[offered("levels.dm", json!("ignore"), true)], T0);
    }
    a.run(&mut server, T0 + 2 * SECOND);
    b.run(&mut server, T0 + 2 * SECOND + 1);
    calm(&mut server, &mut [&mut a, &mut b], T0 + 3 * SECOND);
    for device in [&a, &b] {
        assert_eq!(device.state(SettingsPart::Account), SettingsState::Together);
    }
    assert_eq!(server.writes, 2);
}

#[test]
fn what_another_page_brings_is_compared_and_left_with_it() {
    let mut server = Server::default();
    let mut device = Phone::new();
    let part = SettingsPart::Account;
    let mine = [offered("levels.dm", json!("ignore"), true)];
    let again = |device: &mut Phone, values: &[OfferedSetting], now| {
        let before = device.keeper.shown();
        let offered = device.keeper.offer(part, values, false, now).unwrap();
        assert!(device.keeper.shown() == before);
        (offered.outcome, offered.differs)
    };
    let differs = |name: &str| (OfferOutcome::Differs, vec![name.to_owned()]);
    let joined = (OfferOutcome::Joined, vec![]);
    device.sync(&server, T0);
    assert_eq!(device.offer(&mine, T0), OfferOutcome::Given);
    calm(&mut server, &mut [&mut device], T0);
    assert_eq!(again(&mut device, &mine, T0 + SECOND), joined);
    device.set("levels.dm", json!("notifySilent"), T0 + MINUTE);
    calm(&mut server, &mut [&mut device], T0 + MINUTE);
    // Another browser of the same server, with what it had long ago.
    let old = again(&mut device, &mine, T0 + MINUTE);
    assert_eq!(old, differs("levels.dm"));
    let room = [offered("levels.room", json!("ignore"), true)];
    let other = again(&mut device, &room, T0 + MINUTE);
    assert_eq!(other, differs("levels.room"));
    // One where nothing was ever chosen.
    let untouched = [offered("levels.dm", json!("notifyLoud"), false)];
    assert_eq!(again(&mut device, &untouched, T0 + MINUTE), joined);
    assert_eq!(server.writes, 2);

    // While the backend asks itself, the page is compared with what is in
    // force.
    let mut server = Server::default();
    let (mut a, _) = undecided(&mut server);
    assert_eq!(again(&mut a, &mine, T0 + MINUTE), joined);
    let other = again(&mut a, &room, T0 + MINUTE);
    assert_eq!(other, differs("levels.room"));
}

#[test]
fn keywords_a_device_had_are_joined_with_the_accounts() {
    let part = SettingsPart::AccountPrivate;
    let word = |word: &str| offered(&format!("{KEYWORD}{word}"), json!(true), true);
    let mut server = Server::default();
    let (mut a, mut b) = (Phone::new(), Phone::new());
    let mine = [
        word("tea"),
        word("milk"),
        offered("activity", json!(false), true),
    ];
    for (phone, values) in [(&mut a, &mine[..]), (&mut b, &[word("comet")])] {
        phone.keeper.key(Ok(()));
        phone.sync(&Server::default(), T0);
        phone.keeper.offer(part, values, false, T0).unwrap();
    }
    a.run(&mut server, T0 + 2 * SECOND);
    b.run(&mut server, T0 + 2 * SECOND + 1);
    calm(&mut server, &mut [&mut a, &mut b], T0 + 3 * SECOND);
    assert_eq!(a.state(part), SettingsState::Undecided);
    // One that was removed there since does not come back.
    b.set("keyword:milk", json!(true), T0 + MINUTE);
    b.set("keyword:milk", json!(null), T0 + 2 * MINUTE);
    calm(&mut server, &mut [&mut a, &mut b], T0 + 2 * MINUTE);
    a.keeper.choose(part, SettingsChoice::Together, T0 + HOUR);
    calm(&mut server, &mut [&mut a, &mut b], T0 + HOUR);
    for phone in [&a, &b] {
        let mut words = phone.keeper.shown().keywords;
        words.sort();
        assert_eq!(words, ["comet", "tea"]);
        assert_eq!(phone.value("activity"), None);
    }
}

/// What the account had is known from an earlier run, and shows; whether it
/// still has it only the first sync says, and that is a word of its own.
#[test]
fn a_part_is_settled_with_the_first_sync_of_each_run() {
    let mut server = Server::default();
    let mut device = Phone::new();
    let mine = [offered("theme", json!("dark"), true)];
    let offer = |device: &mut Phone| {
        let values = [offered("theme", json!("light"), true)];
        let part = SettingsPart::You;
        let offered = device.keeper.offer(part, &values, false, T0);
        offered.unwrap().outcome
    };
    device.sync(&server, T0);
    device
        .keeper
        .offer(SettingsPart::You, &mine, false, T0)
        .unwrap();
    calm(&mut server, &mut [&mut device], T0);
    let mut device = device.restart(T0 + MINUTE);
    let early = device.keeper.shown();
    assert_eq!(early.you.kept, SettingsKept::Something);
    assert!(!early.you.settled);
    assert_eq!(offer(&mut device), OfferOutcome::Waits);
    device.sync(&server, T0 + MINUTE);
    let now = device.keeper.shown();
    assert!(now.you.settled && now != early);
    assert_eq!(offer(&mut device), OfferOutcome::Differs);
}

#[test]
fn an_offer_of_the_users_part_is_answered_and_not_kept() {
    let mut server = Server::default();
    let mut device = Phone::new();
    let mine = [offered("theme", json!("dark"), true)];
    let offer = |device: &mut Phone, values: &[OfferedSetting]| {
        let offered = device
            .keeper
            .offer(SettingsPart::You, values, false, T0)
            .unwrap();
        (offered.outcome, offered.differs)
    };
    assert_eq!(offer(&mut device, &mine), (OfferOutcome::Waits, vec![]));
    assert_eq!(device.value("theme"), None);
    device.sync(&server, T0);
    assert_eq!(offer(&mut device, &mine), (OfferOutcome::Given, vec![]));
    assert_eq!(offer(&mut device, &mine), (OfferOutcome::Joined, vec![]));
    let other = [
        offered("theme", json!("system"), false),
        offered("monochrome", json!(true), true),
    ];
    assert_eq!(
        offer(&mut device, &other),
        (
            OfferOutcome::Differs,
            vec!["monochrome".to_owned(), "theme".to_owned()]
        )
    );
    assert_eq!(device.state(SettingsPart::You), SettingsState::Together);
    calm(&mut server, &mut [&mut device], T0);
    assert_eq!(server.writes, 1);
}

#[test]
fn an_account_that_writes_later_does_so_within_hours_and_across_a_restart() {
    let server = Server::default();
    let mut keeper = Keeper::new(Record::default(), T0, || 5 * HOUR + 7);
    keeper.answered(T0);
    let mine = [offered("levels.dm", json!("ignore"), true)];
    keeper
        .offer(SettingsPart::Account, &mine, true, T0)
        .unwrap();
    assert_eq!(keeper.due(T0), Some((T0 + 5 * HOUR + 7, Kind::Account)));
    let mut device = Phone {
        keeper,
        ..Phone::new()
    }
    .restart(T0 + HOUR);
    device.sync(&server, T0 + HOUR);
    assert_eq!(device.due(T0 + HOUR), Some(4 * HOUR + 7));
}

#[test]
fn a_change_that_is_written_later_holds_at_once_and_goes_with_the_next_one() {
    let server = Server::default();
    let mut keeper = Keeper::new(Record::default(), T0, || 5 * HOUR + 7);
    keeper.answered(T0);
    let word = |word: &str| [change(&format!("keyword:{word}"), json!(true))];
    keeper.set(&word("tea"), true, T0).unwrap();
    assert_eq!(keeper.shown().keywords, ["tea"]);
    let mut device = Phone {
        keeper,
        ..Phone::new()
    }
    .restart(T0 + HOUR);
    device.keeper.key(Ok(()));
    device.sync(&server, T0 + HOUR);
    assert_eq!(device.keeper.shown().keywords, ["tea"]);
    assert_eq!(device.due(T0 + HOUR), Some(4 * HOUR + 7));
    // A change of the user's own does not wait, nor for one that does.
    device.keeper.set(&word("milk"), false, T0 + HOUR).unwrap();
    assert_eq!(device.due(T0 + HOUR), Some(WRITE_AFTER));
    device.keeper = Keeper::new(device.keeper.record().clone(), T0 + HOUR, || 5 * HOUR + 7);
    device.keeper.key(Ok(()));
    device.sync(&server, T0 + HOUR);
    device.keeper.set(&word("cup"), true, T0 + HOUR).unwrap();
    assert_eq!(device.due(T0 + HOUR), Some(WRITE_AFTER));
    let mut server = server;
    device.run(&mut server, T0 + HOUR + WRITE_AFTER);
    assert_eq!(server.writes, 1);
    let mut other = Phone::new();
    other.sync(&server, T0 + 2 * HOUR);
    let mut words = other.keeper.shown().keywords;
    words.sort();
    assert_eq!(words, ["cup", "milk", "tea"]);
}

#[test]
fn a_value_kept_with_a_clock_far_ahead_can_still_be_changed() {
    let mut server = Server::default();
    let far = 3 * 366 * DAY;
    let mut device = Phone::with(Record::default(), far as i64);
    device.set("theme", json!("dark"), T0);
    calm(&mut server, &mut [&mut device], T0);
    // Its clock is right again.
    device.off = 0;
    let mut device = device.restart(T0);
    let mut other = Phone::new();
    calm(&mut server, &mut [&mut device, &mut other], T0);
    assert_eq!(other.value("theme"), Some(json!("dark")));
    other.set("theme", json!("light"), T0 + MINUTE);
    calm(&mut server, &mut [&mut device, &mut other], T0 + MINUTE);
    assert_eq!(device.value("theme"), Some(json!("light")));
}

#[test]
fn a_pause_the_homeserver_asked_for_is_kept_through_a_change() {
    let mut device = Phone::new();
    device.sync(&Server::default(), T0);
    device.set("theme", json!("dark"), T0);
    let doc = device.keeper.write(Kind::Preferences, T0 + 2 * SECOND);
    let limit = Failure::ForNow { wait: Some(HOUR) };
    device
        .keeper
        .written(Kind::Preferences, doc, Err(limit), T0 + 2 * SECOND);
    device.set("monochrome", json!(true), T0 + 3 * SECOND);
    device.keeper.reached();
    assert_eq!(device.due(T0 + 2 * SECOND), Some(HOUR));
    assert_eq!(device.keeper.hurry(T0 + 4 * SECOND), Vec::<Kind>::new());
}

#[test]
fn a_sign_out_hurries_what_waits_and_nothing_else() {
    let mut server = Server::default();
    let mut device = Phone::new();
    device.set("theme", json!("dark"), T0);
    assert_eq!(
        device.keeper.hurry(T0),
        Vec::<Kind>::new(),
        "what the account has is not known yet"
    );
    device.sync(&server, T0);
    assert_eq!(device.keeper.hurry(T0), vec![Kind::Preferences]);
    device.run(&mut server, T0);
    assert_eq!(server.writes, 1);
    assert_eq!(device.keeper.hurry(T0), Vec::<Kind>::new());
}

/// The private event, as a device that has the key or not reads it.
fn private(phone: &mut Phone, event: Option<&str>, shut: Option<SettingsLock>, now: u64) {
    if let Some(event) = event {
        let read = match shut {
            Some(lock) => Read::Shut(Some(lock)),
            None => Doc::read(Kind::Private, event, now).into(),
        };
        phone.keeper.arrived(Kind::Private, read, print(event), now);
    }
    phone.keeper.answered(now);
}

fn sealed(entries: Value) -> String {
    json!({ "v": 1, "you": {}, "account": entries }).to_string()
}

const HAS: SettingsPart = SettingsPart::AccountPrivate;

#[test]
fn a_private_choice_is_careful_until_something_is_known() {
    let mut phone = Phone::new();
    let of = |phone: &Phone| {
        let shown = phone.keeper.shown();
        let part = shown.part(HAS).clone();
        (part.careful, part.locked, part.kept, part.values)
    };
    // Nothing is known yet: careful, and no reason to say.
    let nothing = BTreeMap::new;
    assert_eq!(of(&phone), (true, None, SettingsKept::Unknown, nothing()));
    // Something is there that this device cannot read.
    let event = sealed(json!({ "activity": { "v": false, "t": 5 } }));
    private(&mut phone, Some(&event), Some(SettingsLock::Unverified), T0);
    let locked = Some(SettingsLock::Unverified);
    assert_eq!(of(&phone), (true, locked, SettingsKept::Unknown, nothing()));
    // A change here holds here, and waits for the key.
    phone.set("encryptedPreviews", json!(true), T0);
    assert_eq!(phone.value("encryptedPreviews"), Some(json!(true)));
    assert_eq!(phone.due(T0 + DAY), None);
    assert!(phone.keeper.shown().part(HAS).waiting);
    // It can read it: what the account has, and the change.
    phone.keeper.key(Ok(()));
    private(&mut phone, Some(&event), None, T0);
    let (careful, locked, kept, values) = of(&phone);
    assert_eq!(
        (careful, locked, kept),
        (false, None, SettingsKept::Something)
    );
    assert_eq!(values["activity"], json!(false));
    assert_eq!(values["encryptedPreviews"], json!(true));
    let mut server = Server::default();
    phone.run(&mut server, T0 + 3 * SECOND);
    assert_eq!(server.writes, 1);
    // What was known once stays, also when it cannot be read anymore.
    let mut phone = phone.restart(T0 + MINUTE);
    private(
        &mut phone,
        Some(&event),
        Some(SettingsLock::Damaged),
        T0 + MINUTE,
    );
    let (careful, locked, _, values) = of(&phone);
    assert_eq!((careful, locked), (false, Some(SettingsLock::Damaged)));
    assert_eq!(values["activity"], json!(false));
    // Nothing any device wrote is in it: this one, which knows better, puts
    // the settings back after a moment, and no more often than anything.
    phone.keeper.key(Ok(()));
    assert_eq!(phone.due(T0 + MINUTE), Some(REPAIR_AFTER.0));
    phone.run(&mut server, T0 + 2 * MINUTE);
    assert_eq!(server.writes, 2);
    assert_eq!(of(&phone).1, None);
    let other = Some("{\"v\":7}");
    private(
        &mut phone,
        other,
        Some(SettingsLock::Damaged),
        T0 + 3 * MINUTE,
    );
    assert!(phone.due(T0 + 3 * MINUTE).unwrap() >= 9 * MINUTE);

    // One that never read them leaves it to the user.
    let mut new = Phone::new();
    new.keeper.key(Ok(()));
    private(&mut new, other, Some(SettingsLock::Damaged), T0);
    assert_eq!(new.due(T0), None);
    new.keeper.choose(HAS, SettingsChoice::Overwrite, T0);
    new.run(&mut server, T0);
    assert_eq!(server.writes, 3);
    assert_eq!(of(&new).1, None);
}

#[test]
fn an_account_without_a_private_event_has_the_defaults_verified_or_not() {
    let mut phone = Phone::new();
    phone.keeper.key(Err(Some(SettingsLock::Unverified)));
    private(&mut phone, None, None, T0);
    let shown = phone.keeper.shown();
    let part = shown.part(HAS);
    assert!(!part.careful && part.locked.is_none() && !part.waiting);
    assert_eq!(part.kept, SettingsKept::Nothing);
    // Only a change has a reason to wait.
    phone.set("activity", json!(false), T0);
    assert_eq!(phone.due(T0 + DAY), None);
    let shown = phone.keeper.shown();
    assert_eq!(shown.part(HAS).locked, Some(SettingsLock::Unverified));
    phone.keeper.key(Ok(()));
    assert_eq!(phone.due(T0 + MINUTE), Some(0));
    assert_eq!(phone.keeper.shown().part(HAS).locked, None);
}

#[test]
fn what_another_device_encrypts_later_is_careful_here_until_it_opens() {
    let careful = |phone: &Phone| phone.keeper.shown().part(HAS).careful;
    let mut phone = Phone::new();
    private(&mut phone, None, None, T0);
    assert!(!careful(&phone), "there is nothing");
    // The same at the next start, before the homeserver answered.
    let mut phone = phone.restart(T0 + MINUTE);
    assert!(!careful(&phone));
    let event = sealed(json!({ "activity": { "v": false, "t": 5 } }));
    let locked = Some(SettingsLock::Unverified);
    private(&mut phone, Some(&event), locked, T0 + MINUTE);
    assert!(careful(&phone));
    let mut phone = phone.restart(T0 + DAY);
    private(&mut phone, Some(&event), locked, T0 + DAY);
    assert!(careful(&phone));
    // After a reset here, what it never read is written on its careful side.
    let mut reset = phone.restart(T0 + DAY);
    private(&mut reset, Some(&event), locked, T0 + DAY);
    reset.keeper.key(Ok(()));
    reset.keeper.identity_reset(T0 + DAY);
    assert_eq!(reset.value("activity"), Some(json!(false)));
    assert!(!careful(&reset));

    let mut phone = Phone::new();
    private(&mut phone, None, None, T0);
    phone.keeper.key(Ok(()));
    private(&mut phone, Some(&event), None, T0);
    assert!(!careful(&phone));
    // Known since: it stays so when the event cannot be opened anymore.
    let other = Some(SettingsLock::OtherIdentity);
    private(&mut phone, Some(&event), other, T0 + MINUTE);
    assert!(!careful(&phone));
}

#[test]
fn an_event_under_an_earlier_key_is_replaced_by_who_knows_something() {
    let event = sealed(json!({}));
    let outdated = Some(SettingsLock::OtherIdentity);
    // One that knows nothing leaves it.
    let mut new = Phone::new();
    new.keeper.key(Ok(()));
    private(&mut new, Some(&event), outdated, T0);
    assert!(new.keeper.is_outdated(Kind::Private));
    assert_eq!(new.due(T0), None);
    new.set("keyword:tea", json!(true), T0);
    assert_eq!(new.due(T0), Some(WRITE_AFTER));
    // What showed until then goes on showing, and is written with it.
    assert!(new.keeper.shown().part(HAS).careful);
    let mut server = Server::default();
    new.run(&mut server, T0 + 2 * SECOND);
    assert_eq!(new.value("activity"), Some(json!(false)));
    let wrote: Value = serde_json::from_str(&server.events[&Kind::Private]).unwrap();
    assert_eq!(wrote["account"]["activity"], json!({ "v": false, "t": 0 }));
    assert_eq!(wrote["you"]["askBeforeLinks"]["v"], json!(true));
    let told = Some(SettingsNote::CarefulAfterReset);
    assert_eq!(new.keeper.shown().part(HAS).note, told);
    // So is the user of a device that knew typing to be shown: nobody
    // changed that.
    let mut knows = Phone::new();
    knows.keeper.key(Ok(()));
    let before = sealed(json!({ "encryptedPreviews": { "v": true, "t": 5 } }));
    private(&mut knows, Some(&before), None, T0);
    knows.hear(&server, T0 + MINUTE);
    assert_eq!(knows.value("activity"), Some(json!(false)));
    assert_eq!(knows.keeper.shown().part(HAS).note, told);
    knows.keeper.choose(HAS, SettingsChoice::Noted, T0 + MINUTE);
    knows.hear(&server, T0 + HOUR);
    assert_eq!(knows.keeper.shown().part(HAS).note, None, "once");
    // One that takes them for the first time has nothing to be told.
    let mut third = Phone::new();
    third.sync(&server, T0 + HOUR);
    assert_eq!(third.keeper.shown().part(HAS).note, None);

    let mut phone = Phone::new();
    phone.keeper.key(Ok(()));
    let before = sealed(json!({ "keyword:tea": { "v": true, "t": 5 } }));
    private(&mut phone, Some(&before), None, T0);
    assert!(!phone.keeper.is_outdated(Kind::Private));
    private(&mut phone, Some(&event), outdated, T0);
    assert_eq!(phone.due(T0), Some(REPAIR_AFTER.0), "after a moment");
    // Not without the key of the new identity.
    phone.keeper.key(Err(None));
    assert_eq!(phone.due(T0 + DAY), None);
    phone.keeper.key(Ok(()));
    let mut server = Server::default();
    phone.run(&mut server, T0 + MINUTE);
    assert!(server.events[&Kind::Private].contains("keyword:tea"));
    // The homeserver that keeps the old one is not written to without end.
    private(&mut phone, Some(&event), outdated, T0 + MINUTE);
    assert_eq!(phone.due(T0 + MINUTE), Some(10 * MINUTE));
    phone.run(&mut server, T0 + 11 * MINUTE);
    private(&mut phone, Some(&event), outdated, T0 + 11 * MINUTE);
    assert_eq!(phone.due(T0 + 11 * MINUTE), Some(DAY));
}

#[test]
fn a_reset_goes_to_the_careful_side_of_what_was_never_read() {
    let event = sealed(json!({}));
    let mut phone = Phone::new();
    phone.keeper.key(Ok(()));
    phone.set("keyword:tea", json!(true), T0);
    private(
        &mut phone,
        Some(&event),
        Some(SettingsLock::OtherIdentity),
        T0,
    );
    phone.keeper.identity_reset(T0);
    let shown = phone.keeper.shown();
    assert_eq!(shown.part(HAS).values["activity"], json!(false));
    assert_eq!(shown.part(HAS).values["encryptedPreviews"], json!(false));
    let you = shown.part(SettingsPart::YouPrivate);
    assert_eq!(you.values["askBeforeLinks"], json!(true));
    assert_eq!(you.note, Some(SettingsNote::CarefulAfterReset));
    assert_eq!(shown.keywords, ["tea"]);
    let mut server = Server::default();
    phone.run(&mut server, T0 + 2 * SECOND);
    let wrote = server.events[&Kind::Private].clone();
    // Any choice of a device that comes back wins.
    let mut other = Phone::new();
    other.keeper.key(Ok(()));
    other.set("activity", json!(true), T0 - DAY);
    private(&mut other, Some(&wrote), None, T0);
    assert_eq!(other.value("activity"), Some(json!(true)));
    assert_eq!(other.value("encryptedPreviews"), Some(json!(false)));
    // The note is said until it was seen, and outlasts a restart.
    let mut phone = phone.restart(T0 + MINUTE);
    assert!(phone.keeper.shown().part(HAS).note.is_some());
    phone.keeper.choose(HAS, SettingsChoice::Noted, T0 + MINUTE);
    assert!(phone.keeper.shown().part(HAS).note.is_none());

    // One that had read them keeps them, and says nothing.
    let mut knows = Phone::new();
    knows.keeper.key(Ok(()));
    let before = sealed(json!({ "encryptedPreviews": { "v": true, "t": 5 } }));
    private(&mut knows, Some(&before), None, T0);
    private(
        &mut knows,
        Some(&event),
        Some(SettingsLock::OtherIdentity),
        T0,
    );
    knows.keeper.identity_reset(T0);
    assert_eq!(knows.value("encryptedPreviews"), Some(json!(true)));
    assert_eq!(knows.value("activity"), None);
    assert!(knows.keeper.shown().part(HAS).note.is_none());
    assert_eq!(knows.due(T0), Some(WRITE_AFTER));
}

#[test]
fn a_reset_before_the_first_answer_counts_once_the_event_comes() {
    let event = sealed(json!({}));
    let outdated = Some(SettingsLock::OtherIdentity);
    let note = |phone: &Phone| phone.keeper.shown().part(HAS).note;
    for restarts in [false, true] {
        let mut phone = Phone::new();
        phone.keeper.key(Ok(()));
        phone.keeper.identity_reset(T0);
        assert_eq!(note(&phone), None, "nobody knows of an event yet");
        if restarts {
            phone = phone.restart(T0);
            phone.keeper.key(Ok(()));
        }
        private(&mut phone, Some(&event), outdated, T0);
        assert_eq!(note(&phone), Some(SettingsNote::CarefulAfterReset));
        assert_eq!(phone.due(T0), Some(WRITE_AFTER));
        let mut server = Server::default();
        phone.run(&mut server, T0 + 2 * SECOND);
        let wrote: Value = serde_json::from_str(&server.events[&Kind::Private]).unwrap();
        assert_eq!(wrote["account"]["activity"], json!({ "v": false, "t": 0 }));
        // Once.
        phone.keeper.choose(HAS, SettingsChoice::Noted, T0 + MINUTE);
        private(&mut phone, Some(&event), outdated, T0 + MINUTE);
        assert_eq!(note(&phone), None);
    }
    // The account has none, or one written under the new key: nothing to do,
    // also when one that cannot be read comes later.
    for first in [None, Some(event.as_str())] {
        let mut phone = Phone::new();
        phone.keeper.key(Ok(()));
        phone.keeper.identity_reset(T0);
        private(&mut phone, first, None, T0);
        assert_eq!(phone.due(T0), None);
        private(&mut phone, Some("{}"), outdated, T0 + MINUTE);
        assert_eq!(note(&phone), None);
    }
}

#[test]
fn a_new_device_that_finds_nothing_says_so_once_where_others_could_have_written() {
    for (others, event) in [(true, false), (false, false), (true, true)] {
        let mut phone = Phone::new();
        phone.keeper.new_here();
        assert!(!phone.keeper.may_find_nothing(), "before the first answer");
        let entries = sealed(json!({}));
        private(&mut phone, event.then_some(entries.as_str()), None, T0);
        assert_eq!(phone.keeper.may_find_nothing(), !event);
        if !event {
            // Kept until this device is verified, which can take weeks.
            phone = phone.restart(T0 + DAY);
            phone.keeper.answered(T0 + DAY);
            assert!(phone.keeper.may_find_nothing());
            phone.keeper.nothing_found(others);
        }
        assert!(!phone.keeper.may_find_nothing());
        let note = (others && !event).then_some(SettingsNote::NothingFound);
        assert_eq!(phone.keeper.shown().part(HAS).note, note);
    }
    // A device that was here before never does.
    let mut phone = Phone::new();
    private(&mut phone, None, None, T0);
    assert!(!phone.keeper.may_find_nothing());
}

/// A write of `phone` under way: what it writes, and what the homeserver
/// answers with.
fn begins(phone: &mut Phone, kind: Kind, now: u64) -> (Doc, String) {
    let doc = phone.keeper.write(kind, now);
    let content = doc.content(kind).unwrap().to_string();
    (doc, content)
}

#[test]
fn what_comes_during_a_write_is_what_the_account_has_until_it_says_otherwise() {
    const KIND: Kind = Kind::Preferences;
    let mut server = Server::default();
    let (mut a, mut b) = (Phone::new(), Phone::new());
    calm(&mut server, &mut [&mut a, &mut b], T0);
    b.set("theme", json!("light"), T0);
    a.set("theme", json!("dark"), T0 + 100);
    let now = T0 + 3 * SECOND;
    // A's write reaches the homeserver first, then B's, which A hears of
    // before it has its answer.
    let (doc, content) = begins(&mut a, KIND, now);
    b.run(&mut server, now);
    a.sync(&server, now + 100);
    let answer = Ok(print(&content));
    a.keeper.written(KIND, doc, answer, now + 200);
    assert_eq!(a.value("theme"), Some(json!("dark")));
    // It goes again soon, or at once where the session ends.
    assert_eq!(a.due(now + 200), Some(REPAIR_AFTER_WRITE.0));
    let mut leaves = a.restart(now + 300);
    leaves.sync(&server, now + 300);
    assert_eq!(leaves.keeper.hurry(now + 300), [KIND]);
    assert_eq!(leaves.due(now + 300), Some(0));
    leaves.run(&mut server, now + 300);
    assert!(server.events[&KIND].contains("dark"));
    assert_eq!(leaves.keeper.hurry(now + 400), []);

    // The other way round, its own write comes back and nothing is to do.
    let mut c = Phone::new();
    c.sync(&server, T0 + HOUR);
    c.set("theme", json!("system"), T0 + HOUR);
    let now = T0 + HOUR + 2 * SECOND;
    let (doc, content) = begins(&mut c, KIND, now);
    c.sync(&server, now);
    let answer = Ok(print(&content));
    c.keeper.written(KIND, doc, answer, now + 100);
    assert!(c.due(now + 100).is_some());
    server.events.insert(KIND, content);
    c.sync(&server, now + 200);
    assert_eq!(c.due(now + 200), None);
}

#[test]
fn an_event_of_a_newer_version_is_replaced_where_nothing_is_known_and_holds_up_nothing() {
    let mut server = Server::default();
    let newer = json!({ "v": 99, "s": {} }).to_string();
    server.events.insert(Kind::Preferences, newer);
    let mut device = Phone::new();
    device.sync(&server, T0);
    // Another event is written while the user has said nothing.
    device.set("levels.dm", json!("ignore"), T0);
    device.run(&mut server, T0 + 2 * SECOND);
    assert!(server.events.contains_key(&Kind::Account));
    device
        .keeper
        .choose(SettingsPart::You, SettingsChoice::Overwrite, T0 + MINUTE);
    device.set("levels.dm", json!("notifyLoud"), T0 + MINUTE);
    device.run(&mut server, T0 + 2 * MINUTE);
    assert_eq!(server.events[&Kind::Preferences], r#"{"s":{},"v":1}"#);
    assert!(server.events[&Kind::Account].contains("notifyLoud"));
    let shown = device.keeper.shown().you;
    assert_eq!((shown.locked, shown.kept), (None, SettingsKept::Nothing));
    assert_eq!(device.due(T0 + HOUR), None);
}

#[test]
fn another_devices_set_is_no_news_before_the_first_sync() {
    let mut server = Server::default();
    let (mut a, mut b) = (Phone::new(), Phone::new());
    let part = SettingsPart::You;
    for (device, name) in [(&mut a, "pictureRows"), (&mut b, "messageLayout")] {
        device.sync(&server, T0);
        let mine = [offered(name, json!("compact"), true)];
        device.keeper.offer(part, &mine, false, T0).unwrap();
    }
    a.run(&mut server, T0 + 2 * SECOND);
    b.run(&mut server, T0 + 3 * SECOND);
    // A was closed before it heard of B's, and has that from its own store
    // at the next start.
    let mut a = a.restart(T0 + HOUR);
    a.hear(&server, T0 + HOUR);
    let shown = a.keeper.shown().you;
    assert_eq!(shown.state, SettingsState::Together);
    assert_eq!(shown.values.keys().collect::<Vec<_>>(), ["pictureRows"]);
    a.keeper.answered(T0 + HOUR);
    let shown = a.keeper.shown().you;
    assert_eq!(shown.state, SettingsState::Undecided);
    assert_eq!(shown.values.keys().collect::<Vec<_>>(), ["messageLayout"]);
    assert_eq!(shown.differs, ["pictureRows"]);
}

#[test]
fn a_set_that_was_replaced_does_not_come_back() {
    let mut server = Server::default();
    let mut give = |value: Value, at: u64| {
        let mut phone = Phone::new();
        phone.keeper.key(Ok(()));
        private(&mut phone, None, None, T0);
        let mine = [
            offered("activity", value, true),
            offered("keyword:tea", json!(true), true),
        ];
        phone.keeper.offer(HAS, &mine, false, T0).unwrap();
        phone.run(&mut server, at);
        (phone, server.events[&Kind::Private].clone())
    };
    // Two devices gave in the same moment, and the second stands.
    let (mut a, first) = give(json!(true), T0 + 2 * SECOND);
    let (mut phone, second) = give(json!(false), T0 + 3 * SECOND);
    phone.set("keyword:tea", Value::Null, T0 + HOUR);
    phone.set("encryptedPreviews", json!(false), T0 + HOUR);
    phone.run(&mut server, T0 + 2 * HOUR);
    let before = phone.keeper.shown();
    // The first is said again, a year later.
    let later = T0 + 300 * DAY;
    private(&mut phone, Some(&first), None, later);
    let now = phone.keeper.shown();
    let of = |shown: &AccountSettings| shown.part(HAS).clone();
    assert!(of(&now) == of(&before) && now.keywords.is_empty());
    assert_eq!(of(&now).state, SettingsState::Together);
    assert_eq!(phone.due(later), Some(REPAIR_AFTER.0));
    phone.run(&mut server, later + MINUTE);
    assert!(server.events[&Kind::Private].contains("encryptedPreviews"));
    // The device that gave it is asked, whichever it hears of last.
    for event in [&second, &first] {
        private(&mut a, Some(event), None, later);
        assert_eq!(a.state(HAS), SettingsState::Undecided);
        assert_eq!(a.value("activity"), Some(json!(true)), "its screen stays");
    }

    // One that is not written yet goes behind any that is.
    let mut late = Phone::new();
    late.sync(&Server::default(), T0);
    let mine = [offered("levels.dm", json!("ignore"), true)];
    late.offer(&mine, T0 + DAY);
    let theirs = json!({
        "v": 1, "set": doc::set_name(T0), "s": { "levels.room": { "v": "ignore", "t": 0 } },
    });
    let theirs = Server {
        events: BTreeMap::from([(Kind::Account, theirs.to_string())]),
        writes: 0,
    };
    late.sync(&theirs, T0 + DAY + SECOND);
    assert_eq!(late.state(SettingsPart::Account), SettingsState::Undecided);
    assert_eq!(late.due(T0 + DAY + MINUTE), None);
}

#[test]
fn settings_that_were_there_are_missed_and_not_taken_for_none() {
    let of = |phone: &Phone| {
        let shown = phone.keeper.shown();
        (shown.part(HAS).careful, shown.part(HAS).note)
    };
    let event = sealed(json!({}));
    let locked = Some(SettingsLock::Unverified);
    let told = Some(SettingsNote::NothingFound);
    for restarts in [false, true] {
        let mut phone = Phone::new();
        private(&mut phone, Some(&event), locked, T0);
        assert_eq!(of(&phone), (true, None));
        if restarts {
            phone = phone.restart(T0 + HOUR);
        }
        // Emptied, or not there at all any more.
        match restarts {
            true => private(&mut phone, None, None, T0 + HOUR),
            false => private(&mut phone, Some("{}"), None, T0 + HOUR),
        }
        assert_eq!(of(&phone), (true, told));
        phone.keeper.choose(HAS, SettingsChoice::Noted, T0 + HOUR);
        let mut phone = phone.restart(T0 + DAY);
        private(&mut phone, Some("{}"), None, T0 + DAY);
        assert_eq!(of(&phone), (true, None), "told once");
        // The user chooses one: the others are written as they show.
        phone.keeper.key(Ok(()));
        phone.set("encryptedPreviews", json!(true), T0 + DAY);
        let mut server = Server::default();
        phone.run(&mut server, T0 + DAY + MINUTE);
        assert_eq!(of(&phone), (false, None));
        assert_eq!(phone.value("activity"), Some(json!(false)));
        assert_eq!(phone.value("encryptedPreviews"), Some(json!(true)));
    }
}

/// As where another device gave the account its settings in the same moment.
fn goes_by_its_own(phone: &mut Phone, part: SettingsPart) {
    let device = Device {
        state: SettingsState::Undecided,
        entries: OwnEntries::new(),
        later: false,
    };
    phone.keeper.record.device.insert(part, device);
}

#[test]
fn a_word_of_a_newer_version_costs_only_itself() {
    let part = SettingsPart::Account;
    let mut phone = Phone::new();
    phone.sync(&Server::default(), T0);
    goes_by_its_own(&mut phone, part);
    phone.set("levels.dm", json!("ignore"), T0);
    phone.set("theme", json!("dark"), T0);
    let kept = serde_json::to_value(phone.keeper.record()).unwrap();
    let (record, whole) = Record::read(kept.clone());
    assert!(whole);
    assert_eq!(serde_json::to_value(&record).unwrap(), kept);

    let change = |pointer: &str, value: Value| {
        let mut kept = kept.clone();
        let (above, name) = pointer.rsplit_once('/').unwrap();
        kept.pointer_mut(above).unwrap()[name] = value;
        kept
    };
    let entry = json!({ "v": 1, "t": 1 });
    for newer in [
        change("/note", json!("somethingNewer")),
        change("/private", json!("somethingNewer")),
        change("/later", json!([1])),
        change("/device/account/state", json!("somethingNewer")),
        change("/device/accountLater", json!({})),
        change("/known/later", json!({ "parts": {} })),
        change("/known/preferences/parts/later", json!({ "x": entry })),
        change("/known/preferences/parts/you/markdown", json!(7)),
        change("/waiting/later", json!(5)),
        change("/offered", json!(["later"])),
        change("/repairs", json!(null)),
        change("/repairs", json!([])),
    ] {
        let missing = newer["repairs"].is_null();
        let (record, whole) = Record::read(newer);
        assert_eq!(whole, missing, "said, so that it is kept aside");
        let phone = Phone::with(record, 0);
        assert_ne!(phone.state(part), SettingsState::Together);
        assert_eq!(phone.value("levels.dm"), Some(json!("ignore")));
        assert_eq!(phone.value("theme"), Some(json!("dark")));
    }
    // What was seen of the encrypted ones is not known then.
    let (record, _) = Record::read(change("/private", json!("somethingNewer")));
    assert!(Phone::with(record, 0).keeper.shown().part(HAS).careful);
    // One that is no record starts over, which the user is told once.
    for (nothing, note) in [
        (json!(null), Some(SettingsNote::StartedOver)),
        (json!(7), Some(SettingsNote::StartedOver)),
        (json!([]), Some(SettingsNote::StartedOver)),
        (json!({}), None),
    ] {
        let (record, whole) = Record::read(nothing);
        assert_eq!(whole, note.is_none());
        let started = Record {
            note,
            ..Record::default()
        };
        assert_eq!(
            serde_json::to_value(&record).unwrap(),
            serde_json::to_value(started).unwrap()
        );
        let mut phone = Phone::with(record, 0);
        assert_eq!(phone.keeper.shown().part(HAS).note, note);
        phone.keeper.choose(HAS, SettingsChoice::Noted, T0);
        assert_eq!(phone.restart(T0).keeper.shown().part(HAS).note, None);
    }
}

/// A version that kept every setting on the device showed no note, and one of
/// it is no news once this device takes part.
#[test]
fn a_note_from_before_this_device_took_part_ends_with_its_first_offer() {
    let note = |phone: &Phone| phone.keeper.shown().part(HAS).note;
    let mut phone = Phone::with(Record::started_over(), 0);
    phone.sync(&Server::default(), T0);
    assert_eq!(note(&phone), Some(SettingsNote::StartedOver));
    // The user's own settings may be offered at any time: they say nothing.
    let offer = |phone: &mut Phone, part| {
        phone.keeper.offer(part, &[], false, T0).unwrap();
    };
    offer(&mut phone, SettingsPart::You);
    assert_eq!(note(&phone), Some(SettingsNote::StartedOver));
    offer(&mut phone, SettingsPart::Account);
    assert_eq!(note(&phone), None);
    assert_eq!(note(&phone.restart(T0)), None);

    // Damaged later, it does start over from the account, and says so: the
    // page has offered what it had, and does not again.
    let mut phone = Phone::with(Record::started_over(), 0);
    phone.sync(&Server::default(), T0);
    phone.set("levels.dm", json!("ignore"), T0);
    assert_eq!(note(&phone), Some(SettingsNote::StartedOver));
}

#[test]
fn what_a_record_holds_of_a_setting_kept_elsewhere_is_left_out() {
    let part = SettingsPart::Account;
    let mut phone = Phone::new();
    phone.sync(&Server::default(), T0);
    goes_by_its_own(&mut phone, part);
    phone.set("levels.dm", json!("ignore"), T0);
    phone.set("theme", json!("dark"), T0);
    phone.set("activity", json!(false), T0);
    let mut kept = serde_json::to_value(phone.keeper.record()).unwrap();
    // As a version kept them that had them in the other events.
    let entry = json!({ "v": "D MMM YYYY", "t": 5 });
    kept["known"]["preferences"]["parts"]["you"]["dateFormat"] = entry.clone();
    kept["known"]["private"]["parts"]["accountPrivate"]["theme"] = entry.clone();
    kept["device"]["account"]["entries"]["keyword:tea"] =
        json!({ "v": true, "t": 5, "chosen": true });
    // A name nobody knows here may be a newer version's, and stays.
    kept["known"]["preferences"]["parts"]["you"]["later"] = entry;

    let mut phone = Phone::with(Record::read(kept).0, 0);
    phone.keeper.key(Ok(()));
    let mut server = Server::default();
    phone.sync(&server, T0);
    phone.run(&mut server, T0 + MINUTE);
    let open = &server.events[&Kind::Preferences];
    assert!(open.contains("dark") && open.contains("later"), "{open}");
    assert!(!open.contains("dateFormat"), "{open}");
    let sealed = &server.events[&Kind::Private];
    assert!(sealed.contains("activity"), "{sealed}");
    assert!(!sealed.contains("theme"), "{sealed}");
    // The account had none, and got them.
    assert_eq!(phone.state(part), SettingsState::Together);
    assert_eq!(phone.value("levels.dm"), Some(json!("ignore")));
    assert!(phone.keeper.shown().keywords.is_empty());
}

#[test]
fn a_device_without_choices_of_its_own_follows_the_set_that_stands() {
    let part = SettingsPart::Account;
    let gave = |name: &str| [offered(name, json!("ignore"), true)];
    let mut server = Server::default();
    let (mut a, mut b) = (Phone::new(), Phone::new());
    for (phone, name) in [(&mut a, "levels.dm"), (&mut b, "levels.room")] {
        phone.sync(&server, T0);
        phone.offer(&gave(name), T0);
    }
    a.run(&mut server, T0 + 2 * SECOND);
    // One that has the first set from the account alone, one that chose the
    // same, and one whose user changed something of it.
    let (mut new, mut same, mut changed) = (Phone::new(), Phone::new(), Phone::new());
    for phone in [&mut new, &mut same, &mut changed] {
        phone.sync(&server, T0 + 2 * SECOND);
    }
    same.offer(&gave("levels.dm"), T0 + 2 * SECOND);
    changed.set("levels.atRoom", json!("ignore"), T0 + 2 * SECOND);
    b.run(&mut server, T0 + 3 * SECOND);
    let mut new = new.restart(T0 + 3 * SECOND);
    for phone in [&mut a, &mut new, &mut same, &mut changed] {
        phone.sync(&server, T0 + 4 * SECOND);
    }
    assert_eq!(new.state(part), SettingsState::Together);
    assert_eq!(new.value("levels.dm"), None);
    assert_eq!(new.value("levels.room"), Some(json!("ignore")));
    assert_eq!(new.due(T0 + DAY), None);
    for phone in [&a, &same, &changed] {
        assert_eq!(phone.state(part), SettingsState::Undecided);
        assert_eq!(phone.value("levels.dm"), Some(json!("ignore")));
    }
}

#[test]
fn a_record_found_later_takes_in_what_the_run_heard() {
    let part = SettingsPart::Account;
    let mut server = Server::default();
    let mut a = Phone::new();
    a.set("levels.dm", json!("notifySilent"), T0);
    a.set("theme", json!("light"), T0);
    calm(&mut server, &mut [&mut a], T0);
    let mut phone = Phone::new();
    phone.sync(&server, T0);
    goes_by_its_own(&mut phone, part);
    phone.set("levels.dm", json!("ignore"), T0);
    let kept = serde_json::to_value(phone.keeper.record()).unwrap();
    a.set("theme", json!("dark"), T0 + HOUR);
    calm(&mut server, &mut [&mut a], T0 + HOUR);

    let mut again = Phone::new();
    again.sync(&server, T0 + DAY);
    again.keeper.found(Record::read(kept).0, T0 + DAY);
    assert_eq!(again.state(part), SettingsState::Undecided);
    assert_eq!(again.value("levels.dm"), Some(json!("ignore")));
    assert_eq!(again.value("theme"), Some(json!("dark")));
    assert_eq!(again.due(T0 + DAY), None);
}

/// How a history of three devices went whose events, answers and syncs come
/// in any order a homeserver can give them.
struct History {
    /// The minutes until the account had every last change; none if it never
    /// did.
    took: Option<u64>,
    writes: usize,
}

/// `slow`: how many turns of nothing else there are for one of an answer or
/// a sync. A sync tells a device of an event only when it changed since.
fn history(random: &mut impl FnMut(u64) -> u64, slow: u64, gives: bool) -> History {
    const KIND: Kind = Kind::Account;
    const PART: SettingsPart = SettingsPart::Account;
    let names = ["levels.dm", "levels.room", "levels.atRoom", "whoIsOnline"];
    let mut phones = [Phone::new(), Phone::new(), Phone::new()];
    phones
        .iter_mut()
        .for_each(|phone| phone.keeper.answered(T0));
    let (mut event, mut version, mut heard) = (String::new(), 0_u64, [0_u64; 3]);
    let mut open: [Option<(u64, Doc)>; 3] = [None, None, None];
    let mut last = BTreeMap::new();
    let (mut now, mut writes, mut took) = (T0, 0, None);
    if gives {
        for (nth, phone) in phones.iter_mut().enumerate() {
            now += random(5);
            let mine = [offered(names[nth], json!(format!("given{nth}")), true)];
            phone.offer(&mine, now);
        }
    }
    const CHANGES: u64 = 60;
    for step in 0..CHANGES + 60 * 24 * slow {
        now += match step < CHANGES {
            true => random(1500),
            false => MINUTE / slow,
        };
        let at = random(3) as usize;
        let phone = &mut phones[at];
        match random(if step < CHANGES - 20 { 4 } else { 3 }) {
            0 if heard[at] < version => {
                let read = Doc::read(KIND, &event, now);
                phone.keeper.arrived(KIND, read, print(&event), now);
                heard[at] = version;
            }
            1 if open[at].is_none() => {
                if let Some((when, kind)) = phone.keeper.due(now)
                    && when <= now
                {
                    let (doc, content) = begins(phone, kind, now);
                    event = content;
                    version += 1;
                    writes += 1;
                    open[at] = Some((print(&event), doc));
                }
            }
            2 => {
                if let Some((print, doc)) = open[at].take() {
                    phone.keeper.written(KIND, doc, Ok(print), now);
                }
            }
            // Of a device that is asked, a change is its own.
            3 if !gives => {
                let name = names[random(4) as usize];
                // Twice in a millisecond is no later than once.
                now += 1;
                phone.set(name, json!(now), now);
                last.insert(name, now);
            }
            _ => {}
        }
        let has = |value: &u64| event.contains(&format!("\"v\":{value}"));
        let there = match gives {
            false => last.values().all(has),
            // All know the same set.
            true => {
                let sets = phones.each_ref().map(|phone| {
                    let known = phone.keeper.record().known.get(&KIND);
                    known.and_then(|known| known.sets.get(&PART).cloned())
                });
                let name = sets[0].clone();
                sets.iter().all(|set| *set == name)
                    && name.is_some_and(|name| event.contains(&name))
            }
        };
        match there {
            true => took = took.or(Some(now)),
            false => took = None,
        }
        // Everyone has heard it, and has nothing to add: so it stays.
        let rests = there
            && step >= CHANGES
            && open.iter().all(Option::is_none)
            && heard.iter().all(|heard| *heard == version)
            && phones
                .iter_mut()
                .all(|phone| phone.keeper.due(now).is_none());
        if rests {
            for (name, value) in &last {
                let shown = phones.each_ref().map(|phone| phone.value(name));
                assert!(shown.iter().all(|shown| *shown == Some(json!(value))));
            }
            break;
        }
    }
    if gives {
        // One of them stands, and the others kept what they had.
        let stands = phones
            .iter()
            .filter(|phone| phone.state(PART) == SettingsState::Together);
        assert_eq!(stands.count(), 1);
        for (nth, phone) in phones.iter().enumerate() {
            assert_eq!(phone.value(names[nth]), Some(json!(format!("given{nth}"))));
        }
    }
    let quiet = T0 + CHANGES * 1500;
    History {
        took: took.map(|when| when.saturating_sub(quiet) / MINUTE),
        writes,
    }
}

#[test]
fn whatever_the_order_the_account_ends_with_every_last_change() {
    let mut seed = 0x9e37_79b9_7f4a_7c15_u64;
    let mut random = move |most: u64| {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        seed % most
    };
    // An answer after minutes, and after seconds.
    for (slow, rounds, gives) in [
        (1, 3000, false),
        (30, 300, false),
        (1, 1000, true),
        (30, 100, true),
    ] {
        let mut minutes = Vec::new();
        let mut writes = 0;
        for round in 0..rounds {
            let History { took, writes: some } = history(&mut random, slow, gives);
            minutes.push(took.unwrap_or_else(|| panic!("round {round} of {slow}: not in a day")));
            writes += some;
        }
        minutes.sort_unstable();
        let at = |share: usize| minutes[(minutes.len() - 1) * share / 100];
        println!(
            "slow {slow}, gives {gives}: {writes} writes, minutes {} {} {}",
            at(50),
            at(99),
            at(100)
        );
        // Answers and syncs that take minutes themselves take their time.
        let most = match slow {
            1 => 3 * 60,
            _ => 15,
        };
        assert!(at(100) <= most, "{}", at(100));
    }
}
