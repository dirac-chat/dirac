//! What a message from the UI that does not read as an `Up` is answered.

use dirac_protocol::{Down, Up};
use serde_json::{Value, json};

fn answer(text: &str) -> Option<Value> {
    assert!(serde_json::from_str::<Up>(text).is_err(), "{text}");
    Up::unreadable(text).map(|down: Down| serde_json::to_value(down).unwrap())
}

#[test]
fn a_command_fails_and_a_stream_ends() {
    // Half of an emoji: JavaScript holds and writes it, no Rust text can.
    let command = r#"{"params":{"name":"\ud83d"},"method":"room.setName","id":7,"t":"req"}"#;
    let failed = answer(command).unwrap();
    assert_eq!(failed["t"], "res");
    assert_eq!(failed["id"], 7);
    assert_eq!(failed["ok"], false);
    assert_eq!(failed["error"]["code"], "bad_request");
    assert!(!failed.to_string().contains("setName"));
    let nameless = answer(r#"{"t":"req","id":8}"#).unwrap();
    assert_eq!(nameless["id"], 8);
    let stream = r#"{"t":"sub","id":9,"stream":"rooms","account":"\udc00"}"#;
    let ended = answer(stream).unwrap();
    assert_eq!(ended["t"], "end");
    assert_eq!(ended["sub"], 9);
}

#[test]
fn a_message_that_waits_for_nothing_gets_no_answer() {
    for text in [
        "",
        "not json",
        "[]",
        r#"{"t":"req"}"#,
        r#"{"t":"req","id":-1}"#,
        r#"{"t":"req","id":4294967296,"method":"app.hello"}"#,
        r#"{"t":"answer","id":3,"result":{"password":"\ud83d"}}"#,
        r#"{"t":"unsub","id":"3"}"#,
        r#"{"t":"new","id":3}"#,
    ] {
        assert_eq!(answer(text), None, "{text}");
    }
    // One that reads is no matter of this.
    let read = json!({ "t": "req", "id": 1, "method": "app.hello" }).to_string();
    assert!(serde_json::from_str::<Up>(&read).is_ok());
}
