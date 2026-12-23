use dirac_protocol::settings::{SettingsLock, SettingsPart};
use serde_json::{Value, json};

use super::*;

const NOW: u64 = 1_800_000_000_000;

fn read(kind: Kind, content: Value) -> Result<Option<Doc>, SettingsLock> {
    Doc::read(kind, &content.to_string(), NOW)
}

/// The entries of the open event `s` makes.
fn entries(s: Value) -> Entries {
    let doc = read(Kind::Preferences, json!({ "v": 1, "s": s }))
        .unwrap()
        .unwrap();
    doc.parts[&SettingsPart::You].clone()
}

/// The same of the user's encrypted part.
fn yours(you: Value) -> Entries {
    let doc = read(Kind::Private, json!({ "v": 1, "you": you }))
        .unwrap()
        .unwrap();
    doc.parts[&SettingsPart::YouPrivate].clone()
}

fn private(account: Value) -> Entries {
    let doc = read(Kind::Private, json!({ "v": 1, "account": account }))
        .unwrap()
        .unwrap();
    doc.parts[&SettingsPart::AccountPrivate].clone()
}

fn merged(a: &Entries, b: &Entries) -> Entries {
    let mut both = a.clone();
    merge(&mut both, b);
    both
}

/// Numbers that look random and are the same in every run.
struct Dice(u64);

impl Dice {
    fn roll(&mut self, sides: u64) -> u64 {
        self.0 = self
            .0
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        (self.0 >> 33) % sides
    }
}

#[test]
fn an_event_is_read_and_written_as_it_was() {
    let set = set_name(NOW);
    let content = json!({
        "v": 1,
        "s": {
            "theme": { "v": "dark", "t": 5 },
            "compress.lossy": { "v": { "on": true, "askAbove": 4194304, "autoAbove": null }, "t": 0 },
            // Of a newer version: a setting, a value, a field of an entry.
            "wallpaper": { "v": { "file": "x" }, "t": 7 },
            "messageLayout": { "v": "bubbles", "t": 8, "by": "hand" },
        },
        "set": set,
        "seen": [1, 2],
    });
    let doc = read(Kind::Preferences, content.clone()).unwrap().unwrap();
    assert_eq!(doc.content(Kind::Preferences).unwrap(), content);
    let shown = values(&doc.parts[&SettingsPart::You]);
    assert_eq!(shown["theme"], json!("dark"));
    assert_eq!(shown["messageLayout"], json!("bubbles"));
    assert!(
        !shown.contains_key("wallpaper"),
        "not one this version knows"
    );

    let private = json!({
        "v": 1,
        "you": { "askBeforeLinks": { "v": false, "t": 3 } },
        "account": { "keyword:tea": { "v": true, "t": 4 } },
        "accountSet": set,
    });
    let doc = read(Kind::Private, private.clone()).unwrap().unwrap();
    assert_eq!(doc.content(Kind::Private).unwrap(), private);
}

#[test]
fn what_no_version_wrote_is_nothing() {
    for content in [
        "",
        "null",
        "7",
        "[]",
        "{}",
        "{\"s\":{}}",
        "{\"v\":\"1\"}",
        "{\"v\":0}",
        "{\"v\":1.5}",
        "{\"v\":-1}",
        "{",
    ] {
        assert!(
            matches!(Doc::read(Kind::Preferences, content, NOW), Ok(None)),
            "{content}"
        );
    }
    // A version this one writes, with nothing readable in it.
    let doc = read(Kind::Preferences, json!({ "v": 1, "s": "x" }))
        .unwrap()
        .unwrap();
    assert!(doc.parts[&SettingsPart::You].is_empty());
    let deep = format!("{{\"v\":1,\"s\":{}{}}}", "[".repeat(5000), "]".repeat(5000));
    assert!(matches!(Doc::read(Kind::Preferences, &deep, NOW), Ok(None)));
}

#[test]
fn a_newer_form_and_one_that_is_too_large_are_told() {
    assert_eq!(
        read(Kind::Preferences, json!({ "v": 2 })),
        Err(SettingsLock::NewerDirac)
    );
    assert_eq!(
        read(Kind::Private, json!({ "v": 99, "you": {} })),
        Err(SettingsLock::NewerDirac)
    );
    let large = json!({ "v": 1, "s": { "wallpaper": { "v": "x".repeat(MAX_EVENT), "t": 1 } } });
    assert_eq!(read(Kind::Preferences, large), Err(SettingsLock::TooLarge));
    // More of a newer version's than this one keeps: never cut down.
    let unknown = json!({ "v": 1, "s": { "wallpaper": { "v": "x".repeat(MAX_UNKNOWN), "t": 1 } } });
    assert_eq!(
        read(Kind::Preferences, unknown),
        Err(SettingsLock::TooLarge)
    );
    let beside = json!({ "v": 1, "s": {}, "more": "x".repeat(MAX_UNKNOWN) });
    assert_eq!(read(Kind::Preferences, beside), Err(SettingsLock::TooLarge));
}

#[test]
fn a_setting_counts_only_where_it_belongs() {
    let found = entries(json!({
        "theme": { "v": "dark", "t": 1 },
        "activity": { "v": true, "t": 1 },
        "encryptedPreviews": { "v": true, "t": 1 },
        "keyword:tea": { "v": true, "t": 1 },
        "levels.dm": { "v": "ignore", "t": 1 },
    }));
    assert_eq!(found.keys().collect::<Vec<_>>(), ["theme"]);
    let doc = read(
        Kind::Private,
        json!({
            "v": 1,
            "you": { "activity": { "v": true, "t": 1 }, "askBeforeLinks": { "v": false, "t": 1 } },
            "account": { "theme": { "v": "dark", "t": 1 }, "activity": { "v": false, "t": 1 } },
        }),
    );
    let doc = doc.unwrap().unwrap();
    assert_eq!(
        doc.parts[&SettingsPart::YouPrivate]
            .keys()
            .collect::<Vec<_>>(),
        ["askBeforeLinks"]
    );
    assert_eq!(
        doc.parts[&SettingsPart::AccountPrivate]
            .keys()
            .collect::<Vec<_>>(),
        ["activity"]
    );
}

#[test]
fn an_entry_that_is_none_is_left_out_and_the_others_stay() {
    let found = entries(json!({
        "theme": "dark",
        "linkPreviews": { "v": true },
        "markdown": { "t": 5 },
        "monochrome": { "v": true, "t": "5" },
        "showMembership": { "v": true, "t": -5 },
        "pictureRows": { "v": "x".repeat(MAX_TEXT + 1), "t": 5 },
        "compress.lossy": { "v": { "askAbove": 3.5 }, "t": 5 },
        "compress.animated": { "v": (0..600).collect::<Vec<u32>>(), "t": 5 },
        "messageLayout": { "v": "compact", "t": 5 },
        // Of another part.
        "timeZone": { "v": "America/Chicago", "t": 5 },
    }));
    assert_eq!(found.keys().collect::<Vec<_>>(), ["messageLayout"]);
    let words = private(json!({
        "keyword:tea": { "v": true, "t": 5 },
        "keyword:": { "v": true, "t": 5 },
        "keyword:kettle": { "v": "yes", "t": 5 },
        format!("keyword:{}", "x".repeat(MAX_TEXT + 1)): { "v": true, "t": 5 },
    }));
    assert_eq!(items(&words, KEYWORD), ["tea"]);
    // A server's name is one, and stands in the event of its part.
    let servers = yours(json!({
        "exploreServer:two.example": { "v": true, "t": 5 },
        "exploreServer:one.example:8448": { "v": true, "t": 6 },
        "exploreServer:gone.example": { "v": null, "t": 7 },
        "exploreServer:": { "v": true, "t": 5 },
        "exploreServer:no name": { "v": true, "t": 5 },
        "exploreServer:https://three.example": { "v": true, "t": 5 },
        "keyword:tea": { "v": true, "t": 5 },
    }));
    assert_eq!(servers.len(), 3);
    assert_eq!(
        items(&servers, EXPLORE_SERVER),
        ["two.example", "one.example:8448"]
    );
    assert!(values(&servers).is_empty());
    let elsewhere = json!({ "exploreServer:two.example": { "v": true, "t": 5 } });
    assert!(private(elsewhere.clone()).is_empty() && entries(elsewhere).is_empty());
}

#[test]
fn a_time_nothing_can_have_yet_is_void_and_a_change_still_wins() {
    let last = (1u64 << 53) - 1;
    for time in [last, u64::MAX, NOW + AHEAD_MS + 1] {
        let found = private(json!({ "activity": { "v": true, "t": time } }));
        assert!(found.is_empty(), "{time}");
        // Nor one of a setting this version does not know.
        assert!(entries(json!({ "wallpaper": { "v": 1, "t": time } })).is_empty());
    }
    let mut found = private(json!({ "activity": { "v": true, "t": NOW + AHEAD_MS } }));
    assert!(change(&mut found, "activity", json!(false), NOW));
    assert_eq!(found["activity"].time, NOW + AHEAD_MS + 1);

    // This device's own from when its clock was wrong keep their values.
    let mut own = Entries::from([
        ("theme".to_owned(), Entry::new(json!("dark"), last)),
        ("monochrome".to_owned(), Entry::new(json!(true), 5)),
    ]);
    redate(&mut own, NOW);
    assert_eq!(own["theme"], Entry::new(json!("dark"), NOW));
    assert_eq!(own["monochrome"].time, 5);
}

#[test]
fn the_clock_is_never_before_the_day_this_was_built() {
    assert!(built() > 1_766_000_000_000 && built() <= crate::util::now_ms());
    assert!(now() >= built());

    // It goes on all the same, also when it is set back once more.
    let first = AtomicU64::new(u64::MAX);
    let readings = [5000, 7000, 100, 2100, NOW + 5].map(|clock| time(clock, NOW, &first));
    assert_eq!(readings, [NOW, NOW + 2000, NOW, NOW + 2000, NOW + 5]);
    // Set from one wrong time to another, it is not years ahead.
    let later = time(NOW - 1, NOW, &first);
    assert!((NOW..NOW + WRONG_FOR).contains(&later));
}

#[test]
fn a_change_to_a_value_one_has_seen_wins_whatever_the_clock_says() {
    let mut known = entries(json!({ "theme": { "v": "dark", "t": NOW } }));
    assert!(change(&mut known, "theme", json!("light"), 5));
    assert_eq!(known["theme"], Entry::new(json!("light"), NOW + 1));
    assert!(
        !change(&mut known, "theme", json!("light"), NOW + 50),
        "nothing changed"
    );
    assert!(
        !change(&mut known, "monochrome", Value::Null, NOW),
        "it was the default"
    );
    assert!(change(&mut known, "theme", Value::Null, NOW + 50));
    assert_eq!(values(&known), Default::default());
}

#[test]
fn different_changes_both_stay_and_of_one_the_later() {
    let ours =
        entries(json!({ "theme": { "v": "dark", "t": 9 }, "monochrome": { "v": true, "t": 3 } }));
    let theirs =
        entries(json!({ "theme": { "v": "light", "t": 8 }, "markdown": { "v": false, "t": 1 } }));
    let both = merged(&ours, &theirs);
    assert_eq!(
        values(&both),
        [
            ("theme".to_owned(), json!("dark")),
            ("monochrome".to_owned(), json!(true)),
            ("markdown".to_owned(), json!(false)),
        ]
        .into()
    );
    let more = merged(
        &private(json!({ "keyword:tea": { "v": true, "t": 2 } })),
        &private(json!({ "keyword:kettle": { "v": true, "t": 1 } })),
    );
    assert_eq!(items(&more, KEYWORD), ["kettle", "tea"]);
}

#[test]
fn at_the_same_time_the_careful_value_wins() {
    for (name, careless, careful) in [
        ("activity", true, false),
        ("encryptedPreviews", true, false),
    ] {
        let a = private(json!({ (name): { "v": careless, "t": 4 } }));
        let b = private(json!({ (name): { "v": careful, "t": 4 } }));
        assert_eq!(merged(&a, &b)[name].value, json!(careful));
        assert_eq!(merged(&b, &a)[name].value, json!(careful));
    }
}

#[test]
fn devices_agree_in_whatever_order_things_arrive() {
    let names = [
        "theme",
        "monochrome",
        "wallpaper",
        "messageLayout",
        "compress.lossy",
        "markdown",
        "zebra",
    ];
    let mut dice = Dice(42);
    for _ in 0..400 {
        let mut some = || {
            let mut map = serde_json::Map::new();
            for name in names {
                if dice.roll(3) > 0 {
                    let value = match dice.roll(5) {
                        0 => Value::Null,
                        1 => json!(true),
                        2 => json!({ "b": dice.roll(3), "a": [1, 2] }),
                        3 => json!("text"),
                        _ => json!(dice.roll(4)),
                    };
                    let mut entry = json!({ "v": value, "t": dice.roll(4) });
                    if dice.roll(6) == 0 {
                        entry["more"] = json!(dice.roll(2));
                    }
                    map.insert(name.to_owned(), entry);
                }
            }
            entries(Value::Object(map))
        };
        let (a, b, c) = (some(), some(), some());
        assert_eq!(merged(&a, &b), merged(&b, &a));
        assert_eq!(merged(&merged(&a, &b), &c), merged(&a, &merged(&b, &c)));
        let all = merged(&merged(&a, &b), &c);
        assert_eq!(merged(&all, &all), all);
        assert_eq!(merged(&all, &a), all);
        // Whoever has everything has nothing to write.
        assert!(!adds(&a, &all) && !adds(&b, &all) && !adds(&c, &all) && !adds(&all, &all));
        // Whoever adds nothing changes nothing that shows.
        if !adds(&a, &b) {
            assert_eq!(values(&merged(&b, &a)), values(&b));
        }
    }
}

#[test]
fn only_the_latest_removed_keywords_are_kept_on_every_device() {
    let some = |from: u64| {
        let words: serde_json::Map<_, _> = (from..from + 150)
            .map(|at| (format!("keyword:{at}"), json!({ "v": null, "t": at + 1 })))
            .chain([("keyword:tea".to_owned(), json!({ "v": true, "t": 1 }))])
            .collect();
        private(Value::Object(words))
    };
    let (a, b, c) = (some(0), some(100), some(300));
    let all = merged(&merged(&a, &b), &c);
    assert_eq!(all.len(), REMOVED_KEPT + 1);
    assert_eq!(merged(&a, &merged(&c, &b)), all);
    assert!(all.contains_key("keyword:449") && !all.contains_key("keyword:199"));
    assert_eq!(items(&all, KEYWORD), ["tea"]);
}

#[test]
fn a_default_differs_from_a_choice_and_not_from_nothing() {
    let own = |value: Value, time: u64, chosen: bool| Own {
        entry: Entry::new(value, time),
        chosen,
    };
    let theirs = entries(json!({
        "theme": { "v": "dark", "t": 5 },
        "monochrome": { "v": null, "t": 5 },
        "markdown": { "v": false, "t": 5 },
    }));
    let mine = OwnEntries::from([
        ("theme".to_owned(), own(json!("dark"), 0, true)),
        ("monochrome".to_owned(), own(json!(false), 0, false)),
        ("markdown".to_owned(), own(json!(false), 0, true)),
        ("monochrome".to_owned(), own(json!(false), 0, false)),
    ]);
    assert!(differs(&mine, &theirs).is_empty());

    let mut other = mine.clone();
    other.insert("theme".to_owned(), own(json!("system"), 0, false));
    other.insert("monochrome".to_owned(), own(json!(true), 7, true));
    assert_eq!(differs(&other, &theirs), ["monochrome", "theme"]);

    let words = private(json!({
        "keyword:tea": { "v": true, "t": 1 },
        "keyword:old": { "v": null, "t": 1 },
    }));
    let mine = OwnEntries::from([("keyword:kettle".to_owned(), own(json!(true), 0, true))]);
    assert_eq!(differs(&mine, &words), ["keyword:kettle", "keyword:tea"]);
}

#[test]
fn an_event_that_would_be_too_large_is_not_written() {
    let words: Entries = (0..MAX_KEYWORDS)
        .map(|at| (format!("keyword:{at:0200}"), Entry::new(json!(true), NOW)))
        .collect();
    let doc = Doc {
        parts: [(SettingsPart::AccountPrivate, words)].into(),
        ..Doc::default()
    };
    assert!(doc.content(Kind::Private).is_none());
}

#[test]
fn of_two_sets_the_one_written_later_has_the_greater_name() {
    let names = [0, 7, 35, 36, NOW, NOW + 1, NOW + AHEAD_MS].map(set_name);
    assert!(names.is_sorted(), "{names:?}");
    for name in &names {
        assert!(name.len() == 16 && is_set_name(name, NOW), "{name}");
    }
    assert_ne!(set_name(NOW), set_name(NOW));
    // One that would stand for ever, and what is none.
    for name in [
        &set_name(NOW + AHEAD_MS + 1),
        "zzzzzzzzzzzzzzzz",
        "a1b2c3",
        "",
        "0é",
    ] {
        assert!(!is_set_name(name, NOW), "{name}");
        let doc = read(Kind::Preferences, json!({ "v": 1, "s": {}, "set": name }));
        assert!(doc.unwrap().unwrap().sets.is_empty());
    }
}
