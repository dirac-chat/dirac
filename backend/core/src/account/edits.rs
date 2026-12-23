//! Which edits count for a message by how both came: an encrypted message is
//! edited by encrypted events only, as the SDK's timeline has it
//! (`check_validity_of_replacement_events`). A message sent in the clear
//! takes both, as one from before its room was encrypted does.
//!
//! How an event came is known only of the event itself, not of its JSON,
//! which reads the same once decrypted. So the readers of a message take the
//! JSON of it and of its edits from here ([`read`], [`copies`]), before they
//! look for the edit it reads as.

use matrix_sdk::deserialized_responses::{TimelineEvent, TimelineEventKind, UnsignedEventLocation};
use matrix_sdk_ui::timeline::EventTimelineItem;
use serde_json::Value;

use crate::util::raw_value;

const ENCRYPTED: &str = "m.room.encrypted";

/// Whether an event came encrypted, readable here or not.
pub(super) fn sealed(event: &TimelineEvent) -> bool {
    !matches!(event.kind, TimelineEventKind::PlainText { .. }) || {
        let kind = event.raw().get_field::<String>("type");
        kind.ok().flatten().as_deref() == Some(ENCRYPTED)
    }
}

/// Whether a timeline's message came encrypted, readable here or not.
pub(super) fn sealed_item(item: &EventTimelineItem) -> bool {
    item.encryption_info().is_some() || item.content().is_unable_to_decrypt()
}

/// The copies of a message's edits that count for it, as JSON: all of them,
/// or only the encrypted ones where the message came `sealed`; those deleted
/// in any case, which only take away.
pub(super) fn copies<'a>(
    sealed_message: bool,
    edits: impl IntoIterator<Item = &'a TimelineEvent>,
) -> Vec<Value> {
    edits
        .into_iter()
        .filter_map(|edit| Some((raw_value(edit.raw())?, sealed(edit))))
        .filter(|(json, sealed_edit)| {
            !sealed_message || *sealed_edit || super::mentions::redacted(json)
        })
        .map(|(json, _)| json)
        .collect()
}

/// Whether the edit bundled with an event, if there is one, counts for it:
/// `bundled` is its JSON.
pub(super) fn bundled_counts(event: &TimelineEvent, bundled: &Value) -> bool {
    !sealed(event)
        || bundled["type"] == ENCRYPTED
        || event
            .kind
            .unsigned_encryption_map()
            .is_some_and(|bundles| bundles.contains_key(&UnsignedEventLocation::RelationsReplace))
        || super::mentions::redacted(bundled)
}

/// An event as JSON, without the edit bundled with it where that does not
/// count for it.
pub(super) fn read(event: &TimelineEvent) -> Option<Value> {
    let mut json = raw_value(event.raw())?;
    if let Some(bundled) = json.pointer("/unsigned/m.relations/m.replace")
        && !bundled_counts(event, bundled)
        && let Some(relations) = json
            .pointer_mut("/unsigned/m.relations")
            .and_then(Value::as_object_mut)
    {
        relations.remove("m.replace");
    }
    Some(json)
}

#[cfg(test)]
pub(super) mod testing {
    use std::sync::Arc;

    use matrix_sdk::{
        Client,
        deserialized_responses::{
            AlgorithmInfo, DecryptedRoomEvent, EncryptionInfo, TimelineEvent, VerificationState,
        },
        ruma::{UserId, serde::Raw},
    };
    use matrix_sdk_base::crypto::{
        olm::ExportedRoomKey,
        vodozemac::{
            Curve25519PublicKey, Curve25519SecretKey,
            megolm::{GroupSession, InboundGroupSession, SessionConfig},
        },
    };
    use serde_json::{Value, json};

    /// An event of a room as its homeserver has it when it was sent
    /// encrypted, and its key.
    pub fn seal(room_id: &str, mut event: Value) -> (Value, ExportedRoomKey) {
        let mut session = GroupSession::new(SessionConfig::version_1());
        let mut inbound =
            InboundGroupSession::new(&session.session_key(), SessionConfig::version_1());
        let sender_key = Curve25519PublicKey::from(&Curve25519SecretKey::new()).to_base64();
        let plain = json!({
            "type": event["type"], "room_id": room_id, "content": event["content"],
        });
        let relation = event["content"].get("m.relates_to").cloned();
        event["type"] = super::ENCRYPTED.into();
        event["content"] = json!({
            "algorithm": "m.megolm.v1.aes-sha2",
            "ciphertext": session.encrypt(plain.to_string()).to_base64(),
            "session_id": session.session_id(),
            "sender_key": sender_key,
            "device_id": "THEIRS",
        });
        if let Some(relation) = relation {
            event["content"]["m.relates_to"] = relation;
        }
        let key = json!({
            "algorithm": "m.megolm.v1.aes-sha2",
            "room_id": room_id,
            "sender_key": sender_key,
            "session_id": session.session_id(),
            "session_key": inbound.export_at(0).unwrap().to_base64(),
            "sender_claimed_keys": {},
            "forwarding_curve25519_key_chain": [],
        });
        (event, serde_json::from_value(key).unwrap())
    }

    /// Gives a client the key of an event.
    pub async fn import(client: &Client, key: ExportedRoomKey) {
        let export =
            matrix_sdk_base::crypto::encrypt_room_key_export(&[key], "passphrase", 1).unwrap();
        let encryption = client.encryption();
        encryption
            .import_room_keys_from_string(export, "passphrase")
            .await
            .unwrap();
    }

    /// An event sent in the clear.
    pub fn clear(event: &Value) -> TimelineEvent {
        TimelineEvent::from_plaintext(Raw::new(event).unwrap().cast_unchecked())
    }

    /// An event that came encrypted, decrypted.
    pub fn decrypted(event: &Value) -> TimelineEvent {
        TimelineEvent::from_decrypted(
            DecryptedRoomEvent {
                event: Raw::new(event).unwrap().cast_unchecked(),
                encryption_info: Arc::new(EncryptionInfo {
                    sender: UserId::parse(event["sender"].as_str().unwrap()).unwrap(),
                    sender_device: None,
                    forwarder: None,
                    algorithm_info: AlgorithmInfo::MegolmV1AesSha2 {
                        curve25519_key: String::new(),
                        sender_claimed_keys: Default::default(),
                        session_id: None,
                        ratchet_id: None,
                    },
                    verification_state: VerificationState::Verified,
                }),
                unsigned_encryption_info: None,
            },
            None,
        )
    }

    /// A message that says `body`.
    pub fn message(id: &str, ts: u64, body: &str) -> Value {
        json!({
            "type": "m.room.message", "event_id": id,
            "sender": "@friend:example.org", "origin_server_ts": ts,
            "content": { "msgtype": "m.text", "body": body },
        })
    }

    /// An edit that makes `target` say `body`.
    pub fn edit(id: &str, ts: u64, target: &str, body: &str) -> Value {
        let mut edit = message(id, ts, &format!("* {body}"));
        edit["content"]["m.new_content"] = json!({ "msgtype": "m.text", "body": body });
        edit["content"]["m.relates_to"] = json!({ "rel_type": "m.replace", "event_id": target });
        edit
    }
}

#[cfg(test)]
mod tests {
    use matrix_sdk::ruma::{RoomId, event_id};
    use serde_json::json;

    use super::{
        super::mentions::latest_content,
        testing::{clear, decrypted, edit, import, message, seal},
        *,
    };

    const HALL: &str = "!hall:example.org";

    #[test]
    fn a_message_reads_as_the_edits_that_came_as_it_did() {
        let said = message("$said", 1, "at noon");
        let edited = |message: &TimelineEvent, edits: &[TimelineEvent]| {
            let copies = copies(sealed(message), edits);
            latest_content(&read(message).unwrap(), &copies).map(|content| content["body"].clone())
        };
        let one = edit("$one", 2, "$said", "at one");
        let two = edit("$two", 3, "$said", "at two");
        // Sent encrypted: as the encrypted edit reads, whichever is newer.
        let edits = [decrypted(&one), clear(&two)];
        assert_eq!(edited(&decrypted(&said), &edits), Some(json!("at one")));
        assert_eq!(edited(&decrypted(&said), &edits[1..]), None);
        // Sent in the clear: as either.
        assert_eq!(edited(&clear(&said), &edits), Some(json!("at two")));
        let edits = [clear(&one), decrypted(&two)];
        assert_eq!(edited(&clear(&said), &edits), Some(json!("at two")));
        // An edit deleted since is none, however its copy came.
        let mut gone = one.clone();
        gone["content"] = json!({});
        let edits = [decrypted(&one), clear(&gone)];
        assert_eq!(edited(&decrypted(&said), &edits), None);
    }

    #[test]
    fn a_bundled_edit_is_read_where_it_counts() {
        let bundled = |edit: Value| {
            let mut said = message("$said", 1, "at noon");
            said["unsigned"]["m.relations"] = json!({ "m.replace": edit, "m.thread": {} });
            said
        };
        let has_edit = |event: &TimelineEvent| {
            let json = read(event).unwrap();
            assert!(json.pointer("/unsigned/m.relations/m.thread").is_some());
            json.pointer("/unsigned/m.relations/m.replace").is_some()
        };
        let one = edit("$one", 2, "$said", "at one");
        let (sealed_one, _) = seal(HALL, one.clone());
        assert!(has_edit(&clear(&bundled(one.clone()))));
        assert!(has_edit(&clear(&bundled(sealed_one.clone()))));
        assert!(has_edit(&decrypted(&bundled(sealed_one))));
        assert!(!has_edit(&decrypted(&bundled(one))));
    }

    /// What a homeserver gives of an encrypted room, by way of the readers
    /// that ask it: an event read alone, and Recent Mentions.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn what_the_homeserver_gives_reads_as_its_encrypted_edits() {
        use dirac_protocol::timeline::MentionsParams;

        let (mut said, said_key) = seal(HALL, message("$said", 1, "at noon"));
        let (one, one_key) = seal(HALL, edit("$one", 2, "$said", "at one"));
        let two = edit("$two", 3, "$said", "at two, @me:example.org");
        // The older message has an encrypted edit bundled, the newer one an
        // edit in the clear.
        let (mut asked, asked_key) = seal(HALL, message("$asked", 4, "and you?"));
        let asked_edit = edit("$asked-edit", 5, "$asked", "and you, @me:example.org?");
        said["unsigned"] = json!({ "m.relations": { "m.replace": one } });
        asked["unsigned"] = json!({ "m.relations": { "m.replace": asked_edit } });
        let (account, active, dir, _) = super::super::auth::tests::signed_in(move |received| {
            let path = received.path.as_str();
            let get = received.method == "GET";
            if received.method == "POST" && path.contains("/join") {
                Some((200, json!({ "room_id": HALL })))
            } else if get && path.contains("/event/") {
                let asks = path.contains("asked");
                Some((200, if asks { asked.clone() } else { said.clone() }))
            } else if get && path.contains("/relations/") {
                Some((200, json!({ "chunk": [two] })))
            } else if get && path.contains("/messages") {
                Some((200, json!({ "start": "a", "chunk": [asked, two, said] })))
            } else {
                None
            }
        })
        .await;
        let room = active
            .client
            .join_room_by_id(&RoomId::parse(HALL).unwrap())
            .await
            .expect("joined");
        for key in [said_key, one_key, asked_key] {
            import(&active.client, key).await;
        }
        for (id, expected) in [
            (event_id!("$said"), Some(json!("at one"))),
            (event_id!("$asked"), None),
        ] {
            let (_, _, shown, _) = active.with_latest_edit(&room, id, true).await.unwrap();
            assert_eq!(shown.map(|content| content["body"].clone()), expected);
        }
        let mentions = active
            .mentions(MentionsParams {
                room_id: HALL.to_owned(),
                from: None,
                until: None,
                limit: 10,
                names: false,
                scan: None,
            })
            .await
            .unwrap();
        assert_eq!((mentions.scanned, mentions.found), (3, Vec::new()));
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }
}
