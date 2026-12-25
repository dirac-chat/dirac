//! What a page shows first: the account's room list and its spaces as they
//! last were, kept beside the account's stores for a page to read by itself
//! before any backend runs (`web/src/backend/keptStart.ts`). It stands in for
//! the list until the backend sends its own, which replaces it in place.
//!
//! Only on a host whose page can read it so ([`Host::keeps_first_screens`]:
//! the browser). The account's backend alone writes it, and there is one of
//! those (`Host::fences_store_writers`):
//! - only a whole list, of an account that is ready;
//! - at most every [`EVERY`] while something of it changes, and at once when a
//!   room comes to the list or leaves it, when the pinned rooms or the order of
//!   the spaces change, and when the last window that could be seen is hidden;
//! - nothing of a message, of who wrote it, or of any other text the list does
//!   not show ([`shown`]): what is deleted or taken back is never in it;
//! - under the version of the protocol, so that no other build reads it.
//!
//! It goes with the login's stores, and by itself when the cache is cleared.
//! One that cannot be written is deleted: an old one would show what is no
//! longer so, for longer and longer.
//!
//! What it holds comes from what the open streams send (`rooms`, `spaces`, the
//! arranged lists): nothing is read again for it.

use std::{
    collections::HashMap,
    hash::{DefaultHasher, Hash, Hasher},
    sync::{Arc, Mutex},
    time::Duration,
};

use dirac_protocol::{
    Json, PROTOCOL_VERSION,
    accounts::{AccountPhase, AccountSummary},
    rooms::{ArrangedList, Membership, RoomSummary, SpaceNode},
    session::{Session, SyncState},
};
use matrix_sdk::{ruma::OwnedRoomId, ruma::time::Instant, sleep::sleep};
use serde::Serialize;
use tokio::sync::Notify;

use super::{Active, Inner, arranged::type_of, session::SessionTrust};
use crate::host::{FirstScreenWrite, Host};

/// The least time between two writes nothing hurries.
#[cfg(not(test))]
const EVERY: Duration = Duration::from_secs(30);
#[cfg(test)]
const EVERY: Duration = Duration::from_millis(1500);

/// How long the first write of a run waits: the page has its start to do.
#[cfg(not(test))]
const FIRST_AFTER: Duration = Duration::from_secs(3);
#[cfg(test)]
const FIRST_AFTER: Duration = Duration::from_millis(50);

/// The longest pause after writes that failed, one after the other.
const FAILED_AT_MOST: Duration = Duration::from_secs(600);

/// What the page needs beside the rooms.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Head<'a> {
    protocol: u32,
    account: AccountSummary,
    session: Session,
    capabilities: Vec<dirac_protocol::Capability>,
    spaces: &'a [SpaceNode],
    /// The lists the user arranges, by the account data they are in.
    arranged: HashMap<&'static str, &'a Option<Json>>,
}

/// What the streams sent that is not written yet.
#[derive(Default)]
struct Heard {
    /// A whole list came since the start.
    whole: bool,
    /// The rows sent since the last write; none for a room that went.
    rows: HashMap<OwnedRoomId, Option<RoomSummary>>,
    spaces: Option<Vec<SpaceNode>>,
    arranged: HashMap<ArrangedList, Option<Json>>,
    /// The rows of the record, as this run wrote them: what their lists are
    /// decided by, and a mark of their text.
    written: HashMap<OwnedRoomId, (Membership, u64)>,
    /// Something else than a row is not written yet.
    beside: bool,
    /// A room came or went since the last write, or the user arranged a list.
    urgent: bool,
}

impl Heard {
    fn take_row(&mut self, room_id: OwnedRoomId, row: Option<RoomSummary>) {
        let written = self
            .written
            .get(&room_id)
            .map(|(membership, _)| *membership);
        // Before the first write of a run nothing here says what the record
        // has. That write takes every room, a moment after the start.
        self.urgent |=
            !self.written.is_empty() && written != row.as_ref().map(|row| row.membership);
        self.rows.insert(room_id, row);
    }

    fn is_known(&self) -> bool {
        self.whole && self.spaces.is_some() && self.arranged.len() == 2
    }
}

/// The account's first screen, as its streams tell of it.
pub(super) struct FirstScreen {
    kept: bool,
    heard: Mutex<Heard>,
    changed: Notify,
    hidden: Notify,
}

impl FirstScreen {
    pub(super) fn new(host: &dyn Host) -> Self {
        Self {
            // A second backend on the same stores would be a second writer.
            kept: host.keeps_first_screens() && host.fences_store_writers(),
            heard: Default::default(),
            changed: Notify::new(),
            hidden: Notify::new(),
        }
    }

    fn hear(&self, take: impl FnOnce(&mut Heard)) {
        if self.kept {
            take(&mut self.heard.lock().unwrap());
            self.changed.notify_one();
        }
    }

    /// The whole list a stream sent.
    pub(super) fn all_rooms(&self, rooms: &HashMap<OwnedRoomId, RoomSummary>) {
        self.hear(|heard| {
            let gone: Vec<_> = heard
                .written
                .keys()
                .chain(heard.rows.keys())
                .filter(|room_id| !rooms.contains_key(*room_id))
                .cloned()
                .collect();
            for room_id in gone {
                heard.take_row(room_id, None);
            }
            for (room_id, row) in rooms {
                heard.take_row(room_id.clone(), Some(shown(row)));
            }
            heard.whole = true;
        });
    }

    /// One row a stream sent; none for a room that left the list.
    pub(super) fn room(&self, room_id: &OwnedRoomId, row: Option<&RoomSummary>) {
        self.hear(|heard| heard.take_row(room_id.clone(), row.map(shown)));
    }

    pub(super) fn spaces<'a>(&self, nodes: impl Iterator<Item = &'a SpaceNode>) {
        self.hear(|heard| {
            heard.spaces = Some(nodes.cloned().collect());
            heard.beside = true;
        });
    }

    pub(super) fn arranged(&self, list: ArrangedList, content: &Option<Json>) {
        self.hear(|heard| {
            if heard.arranged.get(&list) != Some(content) {
                // Mostly the user's own act, which a start never shows undone.
                heard.urgent |= !heard.written.is_empty();
                heard.arranged.insert(list, content.clone());
                heard.beside = true;
            }
        });
    }

    /// The last window that could be seen was hidden: the page may go at any
    /// moment now.
    pub(super) fn hidden(&self) {
        if self.kept {
            self.hidden.notify_one();
        }
    }
}

/// A room as its row in the list shows it, and as the page needs it to place
/// the row and to open the room. Nothing of a message is in it, nor what only
/// other screens show. A call in it is over by the next start, as likely as
/// not. Its counts are those of an earlier run, and nothing is read on their
/// say.
fn shown(room: &RoomSummary) -> RoomSummary {
    let heroes = room.heroes.iter().filter(|hero| hero.avatar_url.is_some());
    RoomSummary {
        topic: None,
        inviter: None,
        invite_reason: None,
        latest: None,
        has_active_call: false,
        call: None,
        // Of a direct chat, for the picture.
        heroes: match room.is_direct {
            true => heroes.cloned().collect(),
            false => Vec::new(),
        },
        unread: dirac_protocol::rooms::Unread {
            provisional: true,
            ..room.unread
        },
        ..room.clone()
    }
}

fn mark_of(row: &str) -> u64 {
    let mut hasher = DefaultHasher::new();
    row.hash(&mut hasher);
    hasher.finish()
}

impl Inner {
    /// What stands beside the rows, or none while the account is not one a
    /// page can open to.
    fn first_screen_head(&self, active: &Active, heard: &Heard) -> Option<String> {
        let mut account = self.summary.get();
        if account.phase != AccountPhase::Ready
            || account.attention.is_some()
            || account.cleaning.is_some()
            || account.deletion.is_some()
            || active.ended.get()
        {
            return None;
        }
        account.sync = SyncState::Idle;
        account.replaced_sign_ins = None;
        // Nothing is known of the connection, nor of this device's
        // verification, until the next run has read it.
        let session = Session {
            sync: SyncState::Idle,
            unreachable: None,
            refused: false,
            reset_progress: None,
            reset_id: None,
            identity_replaced: false,
            identity_damaged: false,
            identity_missing: false,
            dropped: Vec::new(),
            ..active.session(SessionTrust::default(), true)
        };
        serde_json::to_string(&Head {
            protocol: PROTOCOL_VERSION,
            account,
            session,
            capabilities: self.host.capabilities(),
            spaces: heard.spaces.as_deref()?,
            arranged: heard
                .arranged
                .iter()
                .map(|(list, content)| (type_of(*list), content))
                .collect(),
        })
        .ok()
    }

    /// What there is to write now, if anything. `anew`: the record is made
    /// anew, of all the rows heard.
    fn first_screen_write(&self, active: &Active, anew: bool) -> Option<FirstScreenWrite> {
        let mut heard = active.first_screen.heard.lock().unwrap();
        if !heard.is_known() {
            return None;
        }
        let head = self.first_screen_head(active, &heard)?;
        let mut rooms = Vec::with_capacity(heard.rows.len());
        for (room_id, row) in std::mem::take(&mut heard.rows) {
            let Some(row) = row else {
                if heard.written.remove(&room_id).is_some() {
                    rooms.push((room_id.to_string(), None));
                }
                continue;
            };
            let Ok(text) = serde_json::to_string(&row) else {
                continue;
            };
            let now = (row.membership, mark_of(&text));
            if heard.written.insert(room_id.clone(), now) != Some(now) {
                rooms.push((room_id.to_string(), Some(text)));
            }
        }
        let beside = std::mem::take(&mut heard.beside);
        heard.urgent = false;
        (anew || beside || !rooms.is_empty()).then_some(FirstScreenWrite { anew, head, rooms })
    }
}

async fn drop_kept(host: &dyn Host, location: &str) {
    if let Err(error) = host.drop_first_screen(location).await {
        tracing::warn!(%error, "could not delete the first screen kept before");
    }
}

/// Keeps the first screen of the account at `location` for as long as it runs.
pub(super) async fn keep_task(this: Arc<Inner>, active: Arc<Active>, location: String) {
    let screen = &active.first_screen;
    if !screen.kept {
        return;
    }
    let host = &*this.host;
    let mut ended = active.ended.subscribe();
    // The rooms the stores hold are all there are once the list was whole in
    // some run, which a record tells of. Before that a list grows part by part.
    if !matches!(host.holds_first_screen(&location).await, Ok(true)) {
        active.whole_list().await;
    }
    let mut anew = true;
    let mut failures = 0u32;
    let mut next = Instant::now() + FIRST_AFTER;
    loop {
        let (urgent, waiting) = {
            let heard = screen.heard.lock().unwrap();
            let changed = anew || heard.beside || !heard.rows.is_empty();
            (heard.urgent, changed && heard.is_known())
        };
        if active.ended.get() {
            // Nobody opens to this account now: the start after shows why.
            // Should its session come back, the next run keeps a list again.
            drop_kept(host, &location).await;
            return;
        }
        let due = async {
            match waiting {
                true if urgent => {}
                true => sleep(next.saturating_duration_since(Instant::now())).await,
                false => std::future::pending().await,
            }
        };
        let hidden = tokio::select! {
            () = due => false,
            () = screen.hidden.notified() => true,
            () = screen.changed.notified() => continue,
            _ = ended.next() => continue,
        };
        let Some(write) = this.first_screen_write(&active, anew) else {
            // Nothing new, or not an account to open to now. A page hidden
            // before it was one does not put the first write off.
            if !hidden {
                next = Instant::now() + EVERY;
                screen.heard.lock().unwrap().urgent = false;
            }
            continue;
        };
        let rows = write.rooms.len();
        match host.write_first_screen(&location, write).await {
            Ok(()) => {
                tracing::debug!(rows, anew, "kept the first screen");
                (anew, failures) = (false, 0);
                next = Instant::now() + EVERY;
            }
            Err(error) => {
                tracing::warn!(%error, "could not keep the first screen: the next start does without");
                drop_kept(host, &location).await;
                anew = true;
                failures += 1;
                {
                    let mut heard = screen.heard.lock().unwrap();
                    heard.written.clear();
                    heard.urgent = false;
                }
                sleep((EVERY * (1 << failures.min(8))).min(FAILED_AT_MOST)).await;
                // The rows went with the write: read again, all of them.
                active.rooms_snapshot(&mut HashMap::new()).await;
                next = Instant::now();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use dirac_protocol::{
        UserRef,
        rooms::{RoomCall, Unread},
        timeline::{EventBody, EventSummary},
    };
    use matrix_sdk::ruma::room_id;
    use serde_json::{Value, json};

    use super::*;
    use crate::{
        account::auth::tests::{restarted, signed_in},
        host::{Stores, first_screens},
    };

    fn room(id: &str, name: &str) -> RoomSummary {
        serde_json::from_value(json!({
            "roomId": id, "name": name, "membership": "joined", "isDirect": false,
            "directTargets": [], "isSpace": false, "heroes": [], "joinedCount": 2,
            "invitedCount": 0, "encrypted": false, "encryptionKnown": true,
            "tombstoned": false, "hasActiveCall": false, "favorite": false,
            "lowPriority": false, "unread": Unread::default(),
        }))
        .expect("a room")
    }

    /// What a message, a topic, an invitation says stays out of the record.
    #[test]
    fn a_row_holds_nothing_the_list_does_not_show() {
        let user = |name: &str| UserRef {
            user_id: "@kim:example.org".into(),
            display_name: Some(name.into()),
            avatar_url: None,
        };
        let full = RoomSummary {
            topic: Some("SECRET topic".into()),
            inviter: Some(user("SECRET inviter")),
            invite_reason: Some("SECRET reason".into()),
            heroes: vec![user("SECRET hero")],
            has_active_call: true,
            call: Some(RoomCall {
                participants: vec!["SECRET caller".into()],
                devices: 1,
                mine: false,
                intent: None,
                members: Vec::new(),
            }),
            latest: Some(EventSummary {
                event_id: Some("$SECRET".into()),
                sender: "@SECRET:example.org".into(),
                sender_profile: None,
                ts: 1,
                body: EventBody::Message {
                    event_type: "m.room.message".into(),
                    content: json!({ "body": "SECRET text" }),
                },
                local: false,
                failed: false,
                shield: None,
            }),
            recency_ts: Some(7),
            unread: Unread {
                mentions: 3,
                ..Default::default()
            },
            ..room("!a:example.org", "Pier")
        };
        let kept = shown(&full);
        let text = serde_json::to_string(&kept).unwrap();
        assert!(!text.contains("SECRET"), "{text}");
        assert_eq!((kept.name.as_str(), kept.recency_ts), ("Pier", Some(7)));
        assert_eq!(kept.unread.mentions, 3);
        assert!(kept.unread.provisional, "nothing is read on its say");
        assert!(!kept.has_active_call);
    }

    /// Until `is` holds of the record at `location`.
    async fn until(location: &str, within: Duration, is: impl Fn(&first_screens::Kept) -> bool) {
        tokio::time::timeout(within, async {
            while !first_screens::of(location).is_some_and(|kept| is(&kept)) {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("not kept: {:?}", first_screens::of(location)));
    }

    /// The list is kept whole, then what changes of it: rows with the pace,
    /// a room that goes and a hidden page at once. One that cannot be written
    /// is not left as it was.
    #[tokio::test(flavor = "multi_thread")]
    async fn the_list_is_kept_as_it_changes() {
        const SOON: Duration = Duration::from_millis(700);
        const PATIENCE: Duration = Duration::from_secs(20);
        let (account, active, dir, _log) = signed_in(|_| None).await;
        let location = account
            .inner
            .host
            .store_location(&account.inner.slot, Stores::named(active.stores.as_deref()));
        assert!(first_screens::of(&location).is_none(), "no whole list yet");
        // As a run before left it, with a room that is gone since.
        first_screens::change(&location, |kept| {
            kept.head = "{}".into();
            kept.rooms.insert("!gone:example.org".into(), "{}".into());
        });
        drop(active);
        let (_account, active) = restarted(account, &dir).await;
        let (pier, quay) = (room_id!("!pier:example.org"), room_id!("!quay:example.org"));
        let mut rooms = HashMap::from([
            (pier.to_owned(), room(pier.as_str(), "Pier")),
            (quay.to_owned(), room(quay.as_str(), "Quay")),
        ]);
        let screen = &active.first_screen;
        screen.all_rooms(&rooms);
        tokio::time::sleep(Duration::from_millis(300)).await;
        let kept = first_screens::of(&location).unwrap();
        assert_eq!(kept.writes, 0, "the spaces are not known yet");

        screen.spaces(std::iter::empty());
        screen.arranged(ArrangedList::Spaces, &None);
        screen.arranged(ArrangedList::PinnedRooms, &Some(json!({ "rooms": [pier] })));
        until(&location, PATIENCE, |kept| kept.writes == 1).await;
        let kept = first_screens::of(&location).unwrap();
        assert_eq!(
            kept.rooms.keys().map(String::as_str).collect::<Vec<_>>(),
            [pier.as_str(), quay.as_str()]
        );
        let head: Value = serde_json::from_str(&kept.head).unwrap();
        assert_eq!(head["protocol"], PROTOCOL_VERSION);
        assert_eq!(head["account"]["phase"], "ready");
        assert_eq!(head["account"]["userId"], "@me:example.org");
        assert_eq!(head["session"]["verificationChecking"], true);
        assert_eq!(head["arranged"]["in.cinny.spaces"], Value::Null);
        assert_eq!(
            head["arranged"]["chat.dirac.pinned_rooms"]["rooms"][0],
            pier.as_str()
        );
        assert!(!kept.head.contains("token"), "{}", kept.head);

        // The same list again is no change, a new name waits its turn.
        screen.all_rooms(&rooms);
        rooms.get_mut(pier).unwrap().name = "Long Pier".into();
        screen.room(&pier.to_owned(), rooms.get(pier));
        tokio::time::sleep(SOON).await;
        assert_eq!(first_screens::of(&location).unwrap().writes, 1);
        until(&location, PATIENCE, |kept| {
            kept.writes == 2 && kept.rooms[pier.as_str()].contains("Long Pier")
        })
        .await;

        // Hidden: at once, with what waits.
        rooms.get_mut(quay).unwrap().name = "Long Quay".into();
        screen.room(&quay.to_owned(), rooms.get(quay));
        screen.hidden();
        until(&location, SOON, |kept| {
            kept.rooms[quay.as_str()].contains("Long Quay")
        })
        .await;

        // Unpinned: at once.
        screen.arranged(ArrangedList::PinnedRooms, &Some(json!({ "rooms": [] })));
        until(&location, SOON, |kept| !kept.head.contains(pier.as_str())).await;

        // Left: at once.
        rooms.remove(quay);
        screen.room(&quay.to_owned(), None);
        until(&location, SOON, |kept| kept.rooms.len() == 1).await;
        // And so a room that went while no stream was open.
        rooms.remove(pier);
        rooms.insert(quay.to_owned(), room(quay.as_str(), "Quay"));
        screen.all_rooms(&rooms);
        until(&location, SOON, |kept| {
            kept.rooms.keys().eq([quay.as_str()])
        })
        .await;

        // Full: nothing old stays, and it is kept again once there is space.
        first_screens::change(&location, |kept| kept.full = true);
        screen.room(&quay.to_owned(), None);
        tokio::time::timeout(PATIENCE, async {
            while first_screens::of(&location).is_some() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("the record of before is deleted");
        first_screens::change(&location, |kept| kept.full = false);
        until(&location, PATIENCE, |kept| kept.rooms.is_empty()).await;

        // A session that ended is nothing to open to.
        active.ended.set(true);
        tokio::time::timeout(PATIENCE, async {
            while first_screens::of(&location).is_some() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("no record of a session that ended");
        std::fs::remove_dir_all(dir).ok();
    }
}
