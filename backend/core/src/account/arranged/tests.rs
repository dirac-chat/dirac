//! Moves in the lists the user arranges: what each makes of a list, and with
//! a homeserver that is away or refuses, over a restart.

use std::sync::atomic::AtomicUsize;

use matrix_sdk::{config::SyncSettings, sleep::sleep};

use super::{
    super::{
        auth::tests::{restarted, signed_in},
        fake::Received,
    },
    *,
};
use crate::AccountBackend;

const A: &str = "!a:example.org";
const B: &str = "!b:example.org";
const C: &str = "!c:example.org";
const LEFT: &str = "!left:example.org";

fn before(other: &str) -> ArrangedPlace {
    ArrangedPlace::Before {
        other: other.to_owned(),
    }
}

fn after(other: &str) -> ArrangedPlace {
    ArrangedPlace::After {
        other: other.to_owned(),
    }
}

fn into(folder: &str) -> ArrangedPlace {
    ArrangedPlace::Into {
        folder: folder.to_owned(),
    }
}

fn together(other: &str, folder: &str) -> ArrangedPlace {
    ArrangedPlace::Together {
        other: other.to_owned(),
        folder: folder.to_owned(),
    }
}

fn space(item: &str, to: ArrangedPlace) -> ArrangeParams {
    ArrangeParams {
        list: ArrangedList::Spaces,
        item: item.to_owned(),
        to,
        loose: Vec::new(),
    }
}

fn room(item: &str, to: ArrangedPlace) -> ArrangeParams {
    ArrangeParams {
        list: ArrangedList::PinnedRooms,
        ..space(item, to)
    }
}

fn folder(id: &str, content: &[&str]) -> Value {
    json!({ "id": id, "name": "Mine", "content": content })
}

/// What a move makes of a list; `None` for one that says nothing for it.
fn made(list: Value, asked: ArrangeParams) -> Option<Value> {
    let mut entries = list.as_array().unwrap().clone();
    make(&mut entries, &Move::new(asked), &|id| id != LEFT).then(|| entries.into())
}

#[test]
fn a_space_goes_where_it_is_put() {
    let list = || json!([A, folder("F", &[B]), C]);
    let is = |asked, expected| assert_eq!(made(list(), asked), Some(expected));
    is(space(C, before(A)), json!([C, A, folder("F", &[B])]));
    is(space(A, after(C)), json!([folder("F", &[B]), C, A]));
    // Beside a space in a folder, and in and out of one.
    is(space(C, before(B)), json!([A, folder("F", &[C, B])]));
    is(space(C, after(B)), json!([A, folder("F", &[B, C])]));
    is(space(A, into("F")), json!([folder("F", &[B, A]), C]));
    // A folder goes with its last space.
    is(space(B, before(A)), json!([B, A, C]));
    is(space(B, after("F")), json!([A, B, C]));
    is(space(B, ArrangedPlace::Out), json!([A, C]));
    is(
        space(C, together(A, "N")),
        json!([{ "id": "N", "content": [A, C] }, folder("F", &[B])]),
    );
    // On it already, it stays where it is.
    is(space(A, ArrangedPlace::On), list());
}

#[test]
fn a_folder_goes_where_it_is_put() {
    let list = || json!([A, folder("F", &[B]), folder("G", &[C])]);
    let is = |asked, expected| assert_eq!(made(list(), asked), Some(expected));
    is(
        space("F", before(A)),
        json!([folder("F", &[B]), A, folder("G", &[C])]),
    );
    is(space("F", into("G")), json!([A, folder("G", &[C, B])]));
    is(space("F", before(C)), json!([A, folder("G", &[B, C])]));
    is(
        space("F", together(A, "N")),
        json!([{ "id": "N", "content": [A, B] }, folder("G", &[C])]),
    );
}

#[test]
fn a_move_that_says_nothing_for_the_list_is_not_made() {
    let list = || json!([A, folder("F", &[B]), LEFT]);
    let none = |asked| assert_eq!(made(list(), asked), None);
    // Not on the list any more, left, or nothing to stand beside.
    none(space(C, before(A)));
    none(space(C, ArrangedPlace::Out));
    none(space(LEFT, before(A)));
    none(space("G", before(A)));
    none(space(A, before(C)));
    none(space(A, into("G")));
    none(space(A, together(C, "N")));
    none(space(A, together(LEFT, "N")));
    // Into itself.
    none(space("F", into("F")));
    none(space("F", before(B)));
    assert_eq!(
        made(list(), space(C, ArrangedPlace::On)),
        Some(json!([A, folder("F", &[B]), LEFT, C]))
    );
    assert_eq!(made(list(), space(LEFT, ArrangedPlace::On)), None);
}

/// Pinned and then moved, before the homeserver took either: it is pinned,
/// also where its place is gone.
#[test]
fn what_was_put_on_the_list_is_on_it() {
    let mut entries = vec![json!(A)];
    let moved = Move {
        adds: true,
        ..Move::new(room(C, before(B)))
    };
    assert!(make(&mut entries, &moved, &|_| true));
    assert_eq!(entries, [A, C]);
}

/// The folder a move made is there already where another move was made to
/// the same list before.
#[test]
fn a_folder_is_made_once() {
    let list = json!([{ "id": "N", "content": [A] }, B]);
    assert_eq!(
        made(list, space(B, together(A, "N"))),
        Some(json!([{ "id": "N", "content": [A, B] }]))
    );
    // Its first space is in another one by now.
    assert_eq!(
        made(json!([folder("F", &[A, C]), B]), space(B, together(A, "N"))),
        Some(json!([folder("F", &[A, B, C])]))
    );
}

/// Spaces that show behind the list keep their order when one of them, or
/// something beside them, is moved. One that was left is not put on it.
#[test]
fn loose_spaces_are_put_on_the_list() {
    let asked = ArrangeParams {
        loose: vec![B.to_owned(), LEFT.to_owned(), C.to_owned()],
        ..space(C, before(B))
    };
    assert_eq!(made(json!([A]), asked.clone()), Some(json!([A, C, B])));
    // Another device had put one on it.
    assert_eq!(made(json!([B, A]), asked), Some(json!([C, B, A])));
}

/// What a list holds beside what is moved stays as it is.
#[test]
fn the_rest_of_the_content_is_left_alone() {
    let moves = [
        Move::new(space(B, before(A))),
        Move::new(space(LEFT, before(A))),
    ];
    let content = json!({ "shortcut": [A, 7, LEFT, B], "more": { "x": 1 } });
    let next = with_moves(ArrangedList::Spaces, Some(&content), moves.iter(), &|id| {
        id != LEFT
    });
    assert_eq!(
        next,
        Some(json!({
            "shortcut": [A, 7, LEFT, B], "sidebar": [B, A, 7, LEFT], "more": { "x": 1 },
        }))
    );
    // Nothing to do makes no content.
    let nothing = [Move::new(space(C, ArrangedPlace::Out))];
    for content in [None, Some(content)] {
        let next = with_moves(
            ArrangedList::Spaces,
            content.as_ref(),
            nothing.iter(),
            &|_| true,
        );
        assert_eq!(next, content);
    }
}

fn pinned(rooms: &[&str]) -> Value {
    json!({ "room_ids": rooms })
}

/// Sync brings each content that was written, one after another: none but
/// the last shows. What another device writes does.
#[test]
fn an_earlier_content_does_not_come_back() {
    let (none, one, two) = (pinned(&[]), pinned(&[A]), pinned(&[A, B]));
    let mut state = State::default();
    state.hear(Some(none.clone()));
    state.learn(None, Some(one.clone()));
    state.learn(None, Some(two.clone()));
    for synced in [&none, &one, &two] {
        state.hear(Some(synced.clone()));
        assert_eq!(state.content(), Some(&two));
        assert!(!state.unsure);
    }
    // Undone elsewhere.
    state.hear(Some(one.clone()));
    assert_eq!(state.content(), Some(&one));

    // Written elsewhere while one from here is on its way.
    state.learn(None, Some(two.clone()));
    let other = pinned(&[C]);
    state.hear(Some(other.clone()));
    assert_eq!(state.content(), Some(&other));
    assert!(state.unsure);
    state.hear(Some(two.clone()));
    assert!(!state.unsure);
}

/// A homeserver with the two lists.
#[derive(Default)]
struct Server {
    /// What it has of each type.
    lists: Mutex<Vec<(&'static str, Value)>>,
    /// How often it was asked for one.
    asked: AtomicUsize,
    /// The contents written.
    writes: Mutex<Vec<Value>>,
    /// It answers writes and reads of the lists with this.
    refuses: Mutex<Option<u16>>,
    refused: AtomicUsize,
    /// The rooms that are left.
    left: Mutex<Vec<&'static str>>,
}

impl Server {
    fn answer(&self, received: &Received) -> Option<(u16, Value)> {
        let path = &received.path;
        if path.ends_with("simplified_msc3575/sync") {
            sleep_a_moment();
            let lists = match received.body["conn_id"] == "room-list" {
                true => json!({ "all_rooms": { "count": 1 } }),
                false => json!({}),
            };
            return Some((200, json!({ "pos": "1", "lists": lists, "rooms": {} })));
        }
        if received.method == "GET" && path == "/_matrix/client/v3/sync" {
            static TOKEN: AtomicUsize = AtomicUsize::new(1);
            let left = self.left.lock().unwrap().clone();
            let all = [A, B, C].into_iter();
            let rooms = |gone: bool| -> Value {
                let some = all.clone().filter(|room| left.contains(room) == gone);
                some.map(|room| (room.to_owned(), json!({})))
                    .collect::<serde_json::Map<_, _>>()
                    .into()
            };
            let lists = self.lists.lock().unwrap();
            let events: Vec<Value> = lists
                .iter()
                .map(|(kind, content)| json!({ "type": kind, "content": content }))
                .collect();
            return Some((
                200,
                json!({
                    "next_batch": format!("s{}", TOKEN.fetch_add(1, Ordering::SeqCst)),
                    "account_data": { "events": events },
                    "rooms": { "join": rooms(false), "leave": rooms(true) },
                }),
            ));
        }
        let kind = path.rsplit_once("/account_data/")?.1;
        let kind = type_of(list_of(kind)?);
        if let Some(status) = *self.refuses.lock().unwrap() {
            self.refused.fetch_add(1, Ordering::SeqCst);
            let errcode = match status {
                403 => "M_FORBIDDEN",
                _ => "M_UNKNOWN",
            };
            return Some((status, json!({ "errcode": errcode, "error": "" })));
        }
        if received.method == "GET" {
            self.asked.fetch_add(1, Ordering::SeqCst);
            return Some(match self.has(kind) {
                Some(content) => (200, content),
                None => (404, json!({ "errcode": "M_NOT_FOUND", "error": "" })),
            });
        }
        self.set(kind, received.body.clone());
        self.writes.lock().unwrap().push(received.body.clone());
        Some((200, json!({})))
    }

    fn has(&self, kind: &str) -> Option<Value> {
        let lists = self.lists.lock().unwrap();
        let mut of = lists.iter().filter(|(own, _)| *own == kind);
        of.next().map(|(_, content)| content.clone())
    }

    fn set(&self, kind: &'static str, content: Value) {
        let mut lists = self.lists.lock().unwrap();
        lists.retain(|(own, _)| *own != kind);
        lists.push((kind, content));
    }

    fn refuses(&self, status: Option<u16>) {
        *self.refuses.lock().unwrap() = status;
    }
}

fn sleep_a_moment() {
    std::thread::sleep(Duration::from_millis(50));
}

const SPACES: &str = "in.cinny.spaces";
const PINNED: &str = "chat.dirac.pinned_rooms";

struct Lab {
    server: Arc<Server>,
    account: AccountBackend,
    active: Arc<Active>,
    dir: std::path::PathBuf,
}

async fn eventually(what: &str, is: impl Fn() -> bool) {
    let until = Instant::now() + Duration::from_secs(20);
    while !is() {
        assert!(Instant::now() < until, "not in time: {what}");
        sleep(Duration::from_millis(10)).await;
    }
}

impl Lab {
    /// Signed in to a homeserver that has these lists.
    async fn new(spaces: Value, rooms: &[&str]) -> Self {
        let server = Arc::new(Server::default());
        server.set(SPACES, json!({ "sidebar": spaces }));
        server.set(PINNED, pinned(rooms));
        let answers = server.clone();
        let (account, active, dir, _) = signed_in(move |received| answers.answer(received)).await;
        let lab = Self {
            server,
            account,
            active,
            dir,
        };
        lab.syncs().await;
        lab.active.whole_list().await;
        lab
    }

    /// Sync brings the lists and the rooms as they are.
    async fn syncs(&self) {
        let settings = SyncSettings::default();
        self.active.client.sync_once(settings).await.unwrap();
    }

    async fn moves(&self, asked: ArrangeParams) -> Result<()> {
        self.active.arrange(asked).await
    }

    /// The entries as the user sees them.
    async fn shows(&self, list: ArrangedList) -> Value {
        self.active.stored_arrangement(list).await.unwrap();
        let state = self.active.arranged.of(list).state.lock().unwrap();
        let shown = state.with_waiting(list, state.content(), &|id| self.active.in_room(id));
        entries(list, shown.as_ref()).into()
    }

    fn writes(&self) -> Vec<Value> {
        self.server.writes.lock().unwrap().clone()
    }

    async fn written(&self) {
        eventually("nothing waits", || {
            let lists = [ArrangedList::Spaces, ArrangedList::PinnedRooms];
            lists.into_iter().all(|list| {
                let state = self.active.arranged.of(list).state.lock().unwrap();
                state.waiting.is_empty()
            })
        })
        .await;
    }

    async fn record(&self) -> Option<Vec<u8>> {
        self.active.save_kept(true).await;
        let store = self.active.client.state_store();
        store
            .get_custom_value(b"chat.dirac.kept-acts")
            .await
            .unwrap()
    }

    /// Waits until no record of a move is left: it is let go of a moment
    /// after the move was made, or the user was told.
    async fn forgotten(&self) {
        let until = Instant::now() + Duration::from_secs(20);
        while self.record().await.is_some() {
            assert!(Instant::now() < until, "a record is left");
            sleep(Duration::from_millis(10)).await;
        }
    }

    async fn restart(self) -> Self {
        let Self {
            server,
            account,
            active,
            dir,
        } = self;
        account.shutdown().await;
        drop(active);
        let (account, active) = restarted(account, &dir).await;
        Self {
            server,
            account,
            active,
            dir,
        }
    }

    async fn ends(self) {
        self.account.shutdown().await;
        let _ = std::fs::remove_dir_all(self.dir);
    }
}

/// A move shows at once, is written once, to what sync brought last, and
/// sync that is behind does not undo it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_move_shows_at_once_and_is_written_once() {
    let lab = Lab::new(json!([A, B, C]), &[]).await;
    lab.moves(space(C, before(A))).await.unwrap();
    assert_eq!(lab.shows(ArrangedList::Spaces).await, json!([C, A, B]));
    lab.moves(room(A, ArrangedPlace::On)).await.unwrap();
    assert_eq!(lab.shows(ArrangedList::PinnedRooms).await, json!([A]));
    lab.written().await;
    assert_eq!(lab.writes().len(), 2);
    assert_eq!(
        lab.server.has(SPACES),
        Some(json!({ "sidebar": [C, A, B] }))
    );
    assert_eq!(lab.server.has(PINNED), Some(pinned(&[A])));
    assert_eq!(lab.server.asked.load(Ordering::SeqCst), 0);
    assert_eq!(lab.shows(ArrangedList::Spaces).await, json!([C, A, B]));
    lab.forgotten().await;
    // As it is, a move of what is not there is refused.
    assert!(lab.moves(room(B, before(A))).await.is_err());

    // Undone on another device.
    lab.syncs().await;
    lab.server.set(PINNED, pinned(&[]));
    lab.syncs().await;
    assert_eq!(lab.shows(ArrangedList::PinnedRooms).await, json!([]));
    lab.ends().await;
}

/// Moves that did not get through show at the next start from its first
/// moment, and are made to the lists the homeserver has by then: what
/// another device did meanwhile stays.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn moves_not_taken_are_made_to_the_lists_as_they_are_then() {
    let lab = Lab::new(json!([A, B, C]), &[A]).await;
    lab.server.refuses(Some(502));
    lab.moves(space(C, before(A))).await.unwrap();
    lab.moves(space(B, together(A, "N"))).await.unwrap();
    lab.moves(room(B, ArrangedPlace::On)).await.unwrap();
    lab.moves(room(B, before(A))).await.unwrap();

    let lab = lab.restart().await;
    let folder = json!({ "id": "N", "content": [A, B] });
    assert_eq!(
        lab.shows(ArrangedList::Spaces).await,
        json!([C, folder.clone()])
    );
    assert_eq!(lab.shows(ArrangedList::PinnedRooms).await, json!([B, A]));
    assert!(lab.writes().is_empty());
    // The order another device left meanwhile.
    lab.server
        .set(SPACES, json!({ "sidebar": ["!more:example.org", B, A, C] }));
    lab.server.set(PINNED, pinned(&[C, A]));
    lab.server.refuses(None);
    lab.written().await;
    assert_eq!(
        lab.server.has(SPACES),
        Some(json!({ "sidebar": ["!more:example.org", C, folder] }))
    );
    assert_eq!(lab.server.has(PINNED), Some(pinned(&[C, B, A])));
    assert_eq!(lab.writes().len(), 2);
    lab.forgotten().await;

    // Once is enough.
    let lab = lab.restart().await;
    sleep(Duration::from_millis(500)).await;
    assert_eq!(lab.writes().len(), 2);
    lab.ends().await;
}

/// A space or room that was left meanwhile does not come back, and what was
/// to stand beside something that is gone stays where it is.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_move_of_what_was_left_is_dropped() {
    let lab = Lab::new(json!([A, B, C]), &[C]).await;
    lab.server.refuses(Some(502));
    lab.moves(space(C, before(A))).await.unwrap();
    lab.moves(space(B, before(C))).await.unwrap();
    lab.moves(room(A, ArrangedPlace::On)).await.unwrap();
    // Left on another device, which took it off the list too.
    lab.server.set(SPACES, json!({ "sidebar": [A, B] }));
    lab.server.set(PINNED, pinned(&[]));
    *lab.server.left.lock().unwrap() = vec![C, A];
    lab.syncs().await;

    let lab = lab.restart().await;
    lab.server.refuses(None);
    lab.written().await;
    assert!(lab.writes().is_empty());
    assert_eq!(lab.shows(ArrangedList::Spaces).await, json!([A, B]));
    assert!(lab.active.dropped.get().is_empty());
    lab.forgotten().await;
    lab.ends().await;
}

/// Refused for good, the list shows as the homeserver has it, and the user is
/// told once for each list.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn moves_refused_for_good_are_told() {
    let lab = Lab::new(json!([A, folder("F", &[B]), C]), &[]).await;
    lab.server.refuses(Some(502));
    lab.moves(space(C, before(A))).await.unwrap();
    lab.moves(space("F", before(C))).await.unwrap();
    lab.moves(room(C, ArrangedPlace::On)).await.unwrap();
    let lab = lab.restart().await;
    lab.server.refuses(Some(403));
    lab.written().await;
    eventually("both are told", || lab.active.dropped.get().len() == 2).await;
    let dropped = lab.active.dropped.get();
    for (what, room) in [
        (DroppedSendKind::SpaceOrder, C),
        (DroppedSendKind::PinnedRooms, C),
    ] {
        let one = dropped.iter().find(|one| one.what == what).unwrap();
        assert_eq!((one.room_id.as_str(), one.gave_up), (room, false));
        assert_eq!(one.event_id, None);
    }
    assert_eq!(
        lab.shows(ArrangedList::Spaces).await,
        json!([A, folder("F", &[B]), C])
    );
    lab.forgotten().await;
    lab.ends().await;
}

/// A move from more than seven days ago is not made any more, and the user
/// is told once.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn old_moves_are_given_up() {
    let lab = Lab::new(json!([A, B, C]), &[]).await;
    lab.server.refuses(Some(502));
    let week = 7 * 24 * 3_600_000;
    for (seq, asked) in [space(C, before(A)), space(B, before(A))]
        .into_iter()
        .enumerate()
    {
        let made = Move {
            at: now_ms() - week - 1_000,
            ..Move::new(asked)
        };
        drop(lab.active.kept.arrange(1_000 + seq as u64, made));
    }
    let lab = lab.restart().await;
    lab.server.refuses(None);
    assert_eq!(lab.shows(ArrangedList::Spaces).await, json!([A, B, C]));
    let dropped = lab.active.dropped.get();
    assert_eq!(dropped.len(), 1);
    assert_eq!(dropped[0].what, DroppedSendKind::SpaceOrder);
    assert!(dropped[0].gave_up);
    lab.forgotten().await;
    assert!(lab.writes().is_empty());
    lab.ends().await;
}

/// Moved on before the homeserver took it, only the last place counts, and
/// one record is kept of it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_room_moved_on_is_moved_once() {
    let lab = Lab::new(json!([]), &[A, B]).await;
    lab.server.refuses(Some(502));
    lab.moves(room(C, ArrangedPlace::On)).await.unwrap();
    lab.moves(room(C, before(B))).await.unwrap();
    lab.moves(room(C, before(A))).await.unwrap();
    assert_eq!(lab.shows(ArrangedList::PinnedRooms).await, json!([C, A, B]));
    let record: Value = serde_json::from_slice(&lab.record().await.unwrap()).unwrap();
    assert_eq!(record["moves"].as_array().unwrap().len(), 1);
    assert_eq!(record["moves"][0]["adds"], true);
    // Another device moved the others.
    let lab = lab.restart().await;
    lab.server.set(PINNED, pinned(&[B, A]));
    lab.server.refuses(None);
    lab.written().await;
    assert_eq!(lab.server.has(PINNED), Some(pinned(&[B, C, A])));
    lab.ends().await;
}
