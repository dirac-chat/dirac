use matrix_sdk::ruma::user_id;
use serde_json::json;

use super::*;

fn key(first: u8, identity: &str) -> Key {
    let mut secret = [7_u8; 32];
    secret[0] = first;
    Key {
        secret: Zeroizing::new(secret),
        identity: identity.to_owned(),
    }
}

fn content() -> Value {
    json!({ "v": 1, "account": { "keyword:teapot": { "v": true, "t": 5 } }, "you": {} })
}

#[test]
fn what_is_sealed_opens_with_the_same_key_and_shows_nothing() {
    let (me, key) = (user_id!("@me:example.org"), key(1, "identity"));
    let event = seal(&content(), me, &key).unwrap();
    let text = event.to_string();
    // Words too long to stand in it by chance.
    assert!(!text.contains("teapot") && !text.contains("keyword"));
    let opened = open(&text, me, &key).unwrap();
    assert_eq!(opened.len(), STEP);
    assert_eq!(serde_json::from_str::<Value>(&opened).unwrap(), content());
    // Another nonce each time, so that nobody sees that nothing changed.
    let again = seal(&content(), me, &key).unwrap();
    assert_ne!(again["nonce"], event["nonce"]);
    assert_ne!(again["data"], event["data"]);
}

#[test]
fn its_length_grows_in_steps_and_ends_below_the_largest_event() {
    let (me, key) = (user_id!("@me:example.org"), key(1, "identity"));
    let sized = |length: usize| {
        let around = json!({ "a": "" }).to_string().len();
        seal(&json!({ "a": "x".repeat(length - around) }), me, &key)
    };
    let data = |length| sized(length).unwrap()["data"].as_str().unwrap().len();
    assert_eq!(data(100), data(STEP));
    assert!(data(STEP + 1) > data(STEP));
    let largest = sized(MAX_TEXT).unwrap().to_string();
    assert!(largest.len() <= super::super::doc::MAX_EVENT);
    open(&largest, me, &key).unwrap();
    assert!(sized(MAX_TEXT + 1).is_none());
}

#[test]
fn nothing_about_it_can_be_changed() {
    let (me, own) = (user_id!("@me:example.org"), key(1, "identity"));
    let event = seal(&content(), me, &own).unwrap();
    let open = |event: &Value, user, key: &Key| open(&event.to_string(), user, key).err();
    assert_eq!(open(&event, me, &own), None);
    // Of another account, and under another key of the same identity.
    let other = user_id!("@other:example.org");
    assert_eq!(open(&event, other, &own), Some(SettingsLock::Damaged));
    let foreign = key(2, "identity");
    assert_eq!(open(&event, me, &foreign), Some(SettingsLock::Damaged));
    // Of an identity the account had before, also when it is renamed.
    let new = key(1, "another");
    assert_eq!(open(&event, me, &new), Some(SettingsLock::OtherIdentity));
    let mut renamed = event.clone();
    renamed["key"] = "another".into();
    assert_eq!(open(&renamed, me, &new), Some(SettingsLock::Damaged));
    // A bit of the nonce, and of each end of the text.
    for (field, at) in [("nonce", 0), ("data", 0), ("data", 4000), ("data", 5400)] {
        let mut bytes = Base64::<matrix_sdk::ruma::serde::base64::Standard>::parse(
            event[field].as_str().unwrap(),
        )
        .unwrap()
        .into_inner();
        let at = at.min(bytes.len() - 1);
        bytes[at] ^= 1;
        let mut changed = event.clone();
        changed[field] = Base64::<matrix_sdk::ruma::serde::base64::Standard>::new(bytes)
            .encode()
            .into();
        assert_eq!(
            open(&changed, me, &own),
            Some(SettingsLock::Damaged),
            "{field} {at}"
        );
    }
    for (field, value) in [
        ("v", json!(2)),
        ("v", json!("1")),
        ("v", json!(0)),
        ("nonce", json!("AAAA")),
        ("nonce", json!(null)),
        ("data", json!("")),
        ("data", json!("not base64 ~")),
        ("key", json!(5)),
    ] {
        let mut changed = event.clone();
        changed[field] = value.clone();
        let lock = match value == json!(2) {
            true => SettingsLock::NewerDirac,
            false => SettingsLock::Damaged,
        };
        assert_eq!(open(&changed, me, &own), Some(lock), "{field} {value}");
    }
}

#[test]
fn an_emptied_event_holds_nothing_and_a_huge_one_is_not_read() {
    for empty in ["", "{}", "null", "[]", "7", "{\"v\":"] {
        assert!(is_empty(empty), "{empty}");
    }
    assert!(!is_empty("{\"v\":1}"));
    let huge = json!({ "v": 1, "data": "A".repeat(70_000) }).to_string();
    let key = key(1, "identity");
    let me = user_id!("@me:example.org");
    assert_eq!(open(&huge, me, &key).err(), Some(SettingsLock::TooLarge));
}

/// Made by another implementation, from the seed 00 01 .. 1f: what is
/// written today must open in every later version.
#[test]
fn a_fixed_event_comes_out_as_ever() {
    let secret = [
        0xc9, 0xe3, 0x48, 0xca, 0x1c, 0xcb, 0x50, 0x0c, 0xa3, 0xfe, 0x87, 0x0f, 0xea, 0xc4, 0x76,
        0x83, 0x27, 0xf2, 0xe1, 0xbd, 0x98, 0xff, 0x28, 0x46, 0x47, 0xa5, 0x59, 0x6b, 0x3b, 0x2d,
        0xbc, 0xb1,
    ];
    let key = Key {
        secret: Zeroizing::new(secret),
        identity: "A6EHv/POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbg".to_owned(),
    };
    let me = user_id!("@me:example.org");
    let content = json!({
        "account": { "keyword:tea": { "t": 5, "v": true } }, "v": 1, "you": {},
    });
    let nonce = std::array::from_fn(|at| 100 + u8::try_from(at).unwrap());
    let event = seal_with(&content, me, &key, nonce).unwrap();
    assert_eq!(event["v"], 1);
    assert_eq!(event["key"], key.identity);
    assert_eq!(event["nonce"], "ZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXp7");
    let data = event["data"].as_str().unwrap();
    assert_eq!(data.len(), 5483);
    assert!(data.starts_with("sMeyf+LuJhWDeZ3hlbr5w/ViWnUSS1LNIt1vSdSV+/vs"));
    assert!(data.ends_with("rkWZfv8+xR0bfgFfRi7s33rzn2qRmlUk0hR13ledTaIM"));
    open(&event.to_string(), me, &key).unwrap();
}
