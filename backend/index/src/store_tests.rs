use crate::model::SealedRef;
use dirac_protocol::search::{ReactionPredicate, SearchFilter};
use serde_json::json;

use super::*;

const ROOM: &str = "!a:example.org";
const OTHER: &str = "!b:example.org";
const ALICE: &str = "@alice:example.org";
const BOB: &str = "@bob:example.org";

fn body(text: &str) -> Body {
    Body {
        content: json!({ "msgtype": "m.text", "body": text }),
        text: text.to_owned(),
        msgtype: Some("m.text".to_owned()),
        ..Body::default()
    }
}

fn message(id: &str, room: &str, sender: &str, ts: u64, text: &str) -> Message {
    Message {
        came_encrypted: None,
        event_id: id.to_owned(),
        room_id: room.to_owned(),
        sender: sender.to_owned(),
        ts,
        event_type: "m.room.message".to_owned(),
        kind: MessageKind::Message,
        thread_root: None,
        reply_to: None,
        body: body(text),
    }
}

fn edit(id: &str, target: &str, sender: &str, ts: u64, text: &str) -> Edit {
    Edit {
        came_encrypted: None,
        event_id: id.to_owned(),
        room_id: ROOM.to_owned(),
        target: target.to_owned(),
        sender: sender.to_owned(),
        ts,
        body: body(text),
    }
}

fn reaction(id: &str, target: &str, sender: &str, ts: u64, key: &str) -> Reaction {
    Reaction {
        event_id: id.to_owned(),
        room_id: ROOM.to_owned(),
        target: target.to_owned(),
        sender: sender.to_owned(),
        ts,
        key: key.to_owned(),
        shortcode: None,
    }
}

fn apply(index: &mut Index, changes: Vec<Change>) {
    index.apply(&changes, &[], None).unwrap();
}

fn filter(terms: &str) -> SearchFilter {
    SearchFilter {
        rooms: vec![ROOM.to_owned(), OTHER.to_owned()],
        terms: terms.to_owned(),
        ..SearchFilter::default()
    }
}

fn find(index: &Index, filter: SearchFilter) -> Vec<String> {
    index
        .search(&SearchParams {
            filter,
            order: SearchOrder::Newest,
            limit: 100,
            cursor: None,
        })
        .unwrap()
        .results
        .into_iter()
        .map(|hit| hit.event["event_id"].as_str().unwrap().to_owned())
        .collect()
}

fn ids(list: &[&str]) -> Vec<String> {
    list.iter().map(|s| (*s).to_owned()).collect()
}

#[test]
fn excluded_senders_do_not_use_a_place_in_results_or_the_count() {
    let mut index = Index::in_memory().unwrap();
    apply(
        &mut index,
        vec![
            Change::Message(message("$older", ROOM, ALICE, 1, "lighthouse")),
            Change::Message(message("$ignored", ROOM, BOB, 2, "lighthouse")),
            Change::Message(message("$newer", ROOM, ALICE, 3, "lighthouse")),
        ],
    );
    let filter: SearchFilter = serde_json::from_value(json!({
        "rooms": [ROOM], "terms": "lighthouse", "excludedSenders": [BOB],
    }))
    .unwrap();
    assert_eq!(find(&index, filter.clone()), ids(&["$newer", "$older"]));
    assert_eq!(index.count(&filter).unwrap(), 2);
}

fn text_of(index: &Index, id: &str) -> Option<String> {
    index
        .message(&MessageParams {
            room_id: ROOM.to_owned(),
            event_id: id.to_owned(),
            debug_filter: None,
        })
        .unwrap()
        .map(|hit| hit.event["content"]["body"].as_str().unwrap().to_owned())
}

#[test]
fn words_are_found_whole_in_any_case_and_accent() {
    let mut index = Index::in_memory().unwrap();
    apply(
        &mut index,
        vec![
            Change::Message(message("$1", ROOM, ALICE, 1, "Meet at the Café tonight")),
            Change::Message(message("$2", ROOM, BOB, 2, "cafeteria is closed")),
            Change::Message(message("$3", OTHER, BOB, 3, "東京都に行きます")),
        ],
    );
    assert_eq!(find(&index, filter("cafe")), ids(&["$1"]));
    assert_eq!(find(&index, filter("CAFÉ tonight")), ids(&["$1"]));
    assert_eq!(find(&index, filter("cafe closed")), Vec::<String>::new());
    assert_eq!(find(&index, filter("京都")), ids(&["$3"]));
    assert_eq!(find(&index, filter("都京")), Vec::<String>::new());
    assert_eq!(find(&index, filter("")), ids(&["$3", "$2", "$1"]));
    assert_eq!(find(&index, filter("!!!")), Vec::<String>::new());
    // A room not asked for is not searched.
    let mut only = filter("");
    only.rooms = vec![ROOM.to_owned()];
    assert_eq!(find(&index, only), ids(&["$2", "$1"]));
    only = filter("");
    only.rooms.clear();
    assert_eq!(find(&index, only), Vec::<String>::new());
}

#[test]
fn match_diagnostics_use_the_same_text_and_filters_as_search() {
    let mut index = Index::in_memory().unwrap();
    apply(
        &mut index,
        vec![
            Change::Message(message("$1", ROOM, ALICE, 1, "Meet at the Café")),
            Change::Edit(edit("$2", "$1", ALICE, 2, "Lanterns at the Café")),
        ],
    );
    let read = |filter| {
        index
            .message(&MessageParams {
                room_id: ROOM.to_owned(),
                event_id: "$1".to_owned(),
                debug_filter: Some(filter),
            })
            .unwrap()
            .unwrap()
            .debug
            .unwrap()
    };
    let terms = filter("cafe lanterns");
    let info = read(terms.clone());
    assert_eq!(info.search_text, "Lanterns at the Café");
    assert_eq!(info.fts_search_text, "lanterns at the café");
    assert_eq!(info.fts_query, text::query("cafe lanterns"));
    assert!(info.matched);
    let mut other_sender = terms;
    other_sender.senders = vec![BOB.to_owned()];
    assert!(!read(other_sender).matched);
    assert!(!read(filter("meet")).matched);
}

#[test]
fn an_edit_counts_in_either_order() {
    for edit_first in [false, true] {
        let mut index = Index::in_memory().unwrap();
        let original = Change::Message(message("$1", ROOM, ALICE, 1, "teh cat"));
        let fix = Change::Edit(edit("$2", "$1", ALICE, 2, "the cat"));
        let changes = if edit_first {
            vec![fix, original]
        } else {
            vec![original, fix]
        };
        apply(&mut index, changes);
        assert_eq!(text_of(&index, "$1").as_deref(), Some("the cat"));
        assert_eq!(find(&index, filter("the")), ids(&["$1"]));
        assert_eq!(find(&index, filter("teh")), Vec::<String>::new());
        // The edit is no message of its own.
        assert_eq!(index.count(&filter("")).unwrap(), 1);
    }
}

#[test]
fn only_the_latest_edit_by_the_sender_counts() {
    let mut index = Index::in_memory().unwrap();
    apply(
        &mut index,
        vec![
            Change::Message(message("$1", ROOM, ALICE, 1, "one")),
            Change::Edit(edit("$3", "$1", ALICE, 3, "three")),
            Change::Edit(edit("$2", "$1", ALICE, 2, "two")),
            Change::Edit(edit("$4", "$1", BOB, 4, "hijacked")),
        ],
    );
    assert_eq!(text_of(&index, "$1").as_deref(), Some("three"));
    // Redacting the latest edit brings back the one before it, then the
    // original.
    apply(
        &mut index,
        vec![Change::Redaction {
            room_id: ROOM.to_owned(),
            event_id: "$3".to_owned(),
        }],
    );
    assert_eq!(text_of(&index, "$1").as_deref(), Some("two"));
    assert_eq!(find(&index, filter("three")), Vec::<String>::new());
    apply(
        &mut index,
        vec![Change::Redaction {
            room_id: ROOM.to_owned(),
            event_id: "$2".to_owned(),
        }],
    );
    assert_eq!(text_of(&index, "$1").as_deref(), Some("one"));
    assert_eq!(find(&index, filter("one")), ids(&["$1"]));
}

#[test]
fn an_edited_reply_keeps_its_relation() {
    let mut index = Index::in_memory().unwrap();
    let mut reply = message("$2", ROOM, ALICE, 2, "yes");
    reply.reply_to = Some("$1".to_owned());
    reply.body.content["m.relates_to"] = json!({ "m.in_reply_to": { "event_id": "$1" } });
    apply(
        &mut index,
        vec![
            Change::Message(reply),
            Change::Edit(edit("$3", "$2", ALICE, 3, "yes indeed")),
        ],
    );
    let hit = index
        .message(&MessageParams {
            room_id: ROOM.to_owned(),
            event_id: "$2".to_owned(),
            debug_filter: None,
        })
        .unwrap()
        .unwrap();
    assert_eq!(hit.edited_by.as_deref(), Some("$3"));
    assert_eq!(hit.event["content"]["body"], "yes indeed");
    assert_eq!(
        hit.event["content"]["m.relates_to"]["m.in_reply_to"]["event_id"],
        "$1"
    );
}

#[test]
fn a_redacted_message_goes_and_stays_gone() {
    let mut index = Index::in_memory().unwrap();
    apply(
        &mut index,
        vec![
            Change::Message(message("$1", ROOM, ALICE, 1, "secret plans")),
            Change::Reaction(reaction("$r", "$1", BOB, 2, "👍")),
            Change::Redaction {
                room_id: ROOM.to_owned(),
                event_id: "$1".to_owned(),
            },
        ],
    );
    assert_eq!(find(&index, filter("secret")), Vec::<String>::new());
    // Fetched again from history: still gone.
    apply(
        &mut index,
        vec![Change::Message(message(
            "$1",
            ROOM,
            ALICE,
            1,
            "secret plans",
        ))],
    );
    assert_eq!(find(&index, filter("")), Vec::<String>::new());
    let state = index.state().unwrap();
    assert_eq!(state.rooms.len(), 0);
    // A redaction before its event (history comes newest first).
    apply(
        &mut index,
        vec![
            Change::Redaction {
                room_id: ROOM.to_owned(),
                event_id: "$5".to_owned(),
            },
            Change::Message(message("$5", ROOM, ALICE, 5, "oops")),
        ],
    );
    assert_eq!(find(&index, filter("oops")), Vec::<String>::new());
    // Asked by ID, in its own room only.
    let asked = |index: &mut Index, room: &str| match index
        .handle(Op::Redacted {
            room_id: room.to_owned(),
            event_ids: ids(&["$1", "$5", "$9"]),
        })
        .unwrap()
    {
        Reply::Strings(list) => list,
        _ => panic!("not a list"),
    };
    assert_eq!(asked(&mut index, ROOM), ids(&["$1", "$5"]));
    assert!(asked(&mut index, "!other:example.org").is_empty());
}

#[test]
fn filters_narrow_the_search() {
    let mut index = Index::in_memory().unwrap();
    let mut link = message("$1", ROOM, ALICE, 1, "see https://Example.com/x");
    link.body.domains = vec!["example.com".to_owned()];
    link.body.has_url = true;
    let mut image = message("$2", ROOM, BOB, 2, "cat.png");
    image.body.msgtype = Some("m.image".to_owned());
    let mut ping = message("$3", ROOM, BOB, 3, "hey");
    ping.body.mentioned = vec![ALICE.to_owned()];
    ping.body.mentions_me = true;
    let mut everyone = message("$4", ROOM, ALICE, 4, "all hands");
    everyone.body.mentions_room = true;
    let mut poll = message("$5", ROOM, ALICE, 5, "lunch?");
    poll.kind = MessageKind::Poll;
    apply(
        &mut index,
        vec![
            Change::Message(link),
            Change::Message(image),
            Change::Message(ping),
            Change::Message(everyone),
            Change::Message(poll),
            Change::Reaction(reaction("$r1", "$2", ALICE, 6, "👍")),
            Change::Reaction(reaction("$r2", "$3", BOB, 7, "🎉")),
        ],
    );
    let with = |f: fn(&mut SearchFilter)| {
        let mut filter = filter("");
        f(&mut filter);
        find(&index, filter)
    };
    assert_eq!(
        with(|f| f.senders = vec![BOB.to_owned()]),
        ids(&["$3", "$2"])
    );
    assert_eq!(with(|f| f.mentions_me = true), ids(&["$3"]));
    assert_eq!(with(|f| f.mentions_room = true), ids(&["$4"]));
    assert_eq!(with(|f| f.mentioned = vec![ALICE.to_owned()]), ids(&["$3"]));
    assert_eq!(
        with(|f| f.domains = vec!["EXAMPLE.com".to_owned()]),
        ids(&["$1"])
    );
    assert_eq!(with(|f| f.has = vec![HasKind::Image]), ids(&["$2"]));
    assert_eq!(
        with(|f| f.has = vec![HasKind::Url, HasKind::Poll]),
        ids(&["$5", "$1"])
    );
    assert_eq!(
        with(|f| f.reactions = vec![ReactionPredicate {
            keys: vec!["👍".to_owned()],
            sender: None,
        }]),
        ids(&["$2"])
    );
    assert_eq!(
        with(|f| f.reactions = vec![ReactionPredicate {
            keys: Vec::new(),
            sender: Some(BOB.to_owned()),
        }]),
        ids(&["$3"])
    );
    assert_eq!(
        with(|f| {
            f.after = Some(2);
            f.before = Some(4);
        }),
        ids(&["$4", "$3", "$2"])
    );
    assert_eq!(index.count(&filter("")).unwrap(), 5);
}

#[test]
fn pages_follow_on_in_every_order() {
    let mut index = Index::in_memory().unwrap();
    let mut changes = Vec::new();
    for i in 0..25u64 {
        // Pairs share a time.
        let text = if i % 2 == 0 {
            "apple apple apple"
        } else {
            "apple pie"
        };
        changes.push(Change::Message(message(
            &format!("$m{i:02}"),
            ROOM,
            ALICE,
            i / 2,
            text,
        )));
    }
    apply(&mut index, changes);
    for (order, terms) in [
        (SearchOrder::Newest, "apple"),
        (SearchOrder::Oldest, "apple"),
        (SearchOrder::Rank, "apple"),
        (SearchOrder::Newest, ""),
        (SearchOrder::Oldest, ""),
    ] {
        let mut seen = Vec::new();
        let mut cursor = None;
        loop {
            let page = index
                .search(&SearchParams {
                    filter: filter(terms),
                    order,
                    limit: 7,
                    cursor: cursor.take(),
                })
                .unwrap();
            assert!(page.results.len() <= 7);
            seen.extend(
                page.results
                    .iter()
                    .map(|h| h.event["event_id"].as_str().unwrap().to_owned()),
            );
            match page.next {
                Some(next) => cursor = Some(next),
                None => break,
            }
        }
        assert_eq!(seen.len(), 25, "{order:?}");
        let mut unique = seen.clone();
        unique.sort();
        unique.dedup();
        assert_eq!(unique.len(), 25, "{order:?}");
        match order {
            SearchOrder::Newest => assert_eq!(seen[0], "$m24"),
            SearchOrder::Oldest => assert_eq!(seen[0], "$m00"),
            // The messages that say it most come first.
            SearchOrder::Rank => assert!(
                seen[..13]
                    .iter()
                    .all(|id| { id[2..].parse::<u32>().unwrap() % 2 == 0 })
            ),
        }
    }
}

#[test]
fn history_that_comes_later_still_sorts_by_time() {
    let mut index = Index::in_memory().unwrap();
    // New messages first, then the history before them, then one from a
    // clock far in the future.
    apply(
        &mut index,
        vec![
            Change::Message(message("$c", ROOM, ALICE, 3_000, "tea")),
            Change::Message(message("$d", ROOM, ALICE, 4_000, "tea")),
        ],
    );
    apply(
        &mut index,
        vec![
            Change::Message(message("$a", ROOM, ALICE, 1_000, "tea")),
            Change::Message(message("$b", ROOM, ALICE, 3_000, "tea")),
            // The largest time a Matrix event can carry.
            Change::Message(message("$z", ROOM, ALICE, (1 << 53) - 1, "tea")),
        ],
    );
    for terms in ["tea", ""] {
        assert_eq!(
            find(&index, filter(terms))[..4],
            // Of two messages of the same millisecond, the one indexed later
            // counts as the later.
            ids(&["$z", "$d", "$b", "$c"])[..],
            "{terms:?}"
        );
        let oldest = index
            .search(&SearchParams {
                filter: filter(terms),
                order: SearchOrder::Oldest,
                limit: 3,
                cursor: None,
            })
            .unwrap();
        assert_eq!(
            oldest.results[0].event["event_id"],
            json!("$a"),
            "{terms:?}"
        );
    }
}

#[test]
fn called_off_pages_and_left_rooms_write_nothing() {
    let mut index = Index::in_memory().unwrap();
    let page = |id: &str, epoch: u64| Op::Apply {
        changes: vec![Change::Message(message(id, ROOM, ALICE, 5, "late page"))],
        heads: Vec::new(),
        progress: Some(Progress::Back {
            room_id: ROOM.to_owned(),
            token: Some("t".to_owned()),
            done: false,
            epoch,
            from: None,
        }),
        joined: Vec::new(),
        seen: u64::MAX,
        choice: None,
    };
    let epoch_of = |job: Option<Job>| match job {
        Some(Job::Back { epoch, .. } | Job::Gap { epoch, .. }) => epoch,
        None => panic!("a job"),
    };
    // Un-picked while its page was fetched.
    index.pick(ROOM, true).unwrap();
    let epoch = epoch_of(index.next_job(0).unwrap());
    index.pick(ROOM, false).unwrap();
    index.handle(page("$1", epoch)).unwrap();
    // Reset, keeping the pick, while its page was fetched.
    index.pick(ROOM, true).unwrap();
    let epoch = epoch_of(index.next_job(0).unwrap());
    index.handle(Op::Reset { keep_picks: true }).unwrap();
    index.handle(page("$2", epoch)).unwrap();
    // Turned off while its page was fetched.
    let epoch = epoch_of(index.next_job(0).unwrap());
    index.handle(Op::SetEnabled(false)).unwrap();
    index.handle(Op::SetEnabled(true)).unwrap();
    index.handle(page("$3", epoch)).unwrap();
    assert_eq!(find(&index, filter("late")), Vec::<String>::new());
    // A page of the job as it stands is written.
    let epoch = epoch_of(index.next_job(0).unwrap());
    index.handle(page("$4", epoch)).unwrap();
    assert_eq!(find(&index, filter("late")), ids(&["$4"]));

    // While indexing is off, only redactions are taken.
    index.handle(Op::SetEnabled(false)).unwrap();
    apply(
        &mut index,
        vec![
            Change::Message(message("$5", ROOM, ALICE, 6, "while off")),
            Change::Redaction {
                room_id: ROOM.to_owned(),
                event_id: "$4".to_owned(),
            },
        ],
    );
    index.handle(Op::SetEnabled(true)).unwrap();
    assert_eq!(find(&index, filter("off")), Vec::<String>::new());
    assert_eq!(find(&index, filter("late")), Vec::<String>::new());

    // A room left takes nothing more until a sync has the account in it.
    apply(
        &mut index,
        vec![Change::Message(message(
            "$6",
            OTHER,
            BOB,
            7,
            "before leaving",
        ))],
    );
    index
        .handle(Op::Leave {
            room_id: OTHER.to_owned(),
            forget: false,
        })
        .unwrap();
    apply(
        &mut index,
        vec![Change::Message(message(
            "$7",
            OTHER,
            BOB,
            8,
            "after leaving",
        ))],
    );
    assert_eq!(find(&index, filter("leaving")), ids(&["$6"]));
    index
        .handle(Op::Apply {
            changes: vec![Change::Message(message(
                "$8",
                OTHER,
                BOB,
                9,
                "back leaving",
            ))],
            heads: Vec::new(),
            progress: None,
            joined: vec![OTHER.to_owned()],
            seen: u64::MAX,
            choice: None,
        })
        .unwrap();
    assert_eq!(find(&index, filter("leaving")), ids(&["$8", "$6"]));
    // Forgotten: all of it goes.
    index
        .handle(Op::Leave {
            room_id: OTHER.to_owned(),
            forget: true,
        })
        .unwrap();
    assert_eq!(find(&index, filter("leaving")), Vec::<String>::new());
}

#[test]
fn relations_count_in_their_room_and_not_after_a_redaction() {
    let mut index = Index::in_memory().unwrap();
    apply(
        &mut index,
        vec![
            Change::Message(message("$1", ROOM, ALICE, 1, "original words")),
            Change::Message(message("$2", ROOM, ALICE, 2, "taken back")),
        ],
    );
    // The same sender, in another room, naming the message.
    let mut elsewhere = edit("$e1", "$1", ALICE, 3, "hijacked words");
    elsewhere.room_id = OTHER.to_owned();
    let mut far_reaction = reaction("$r1", "$1", BOB, 3, "👍");
    far_reaction.room_id = OTHER.to_owned();
    apply(
        &mut index,
        vec![Change::Edit(elsewhere), Change::Reaction(far_reaction)],
    );
    assert_eq!(find(&index, filter("hijacked")), Vec::<String>::new());
    assert_eq!(find(&index, filter("original")), ids(&["$1"]));
    let hit = index
        .message(&MessageParams {
            room_id: ROOM.to_owned(),
            event_id: "$1".to_owned(),
            debug_filter: None,
        })
        .unwrap()
        .unwrap();
    assert!(hit.reactions.is_empty(), "{:?}", hit.reactions);
    // A redaction in another room does not take the message.
    apply(
        &mut index,
        vec![Change::Redaction {
            room_id: OTHER.to_owned(),
            event_id: "$1".to_owned(),
        }],
    );
    assert_eq!(find(&index, filter("original")), ids(&["$1"]));

    // An edit or a reaction that arrives after its message was taken back
    // puts nothing back.
    apply(
        &mut index,
        vec![Change::Redaction {
            room_id: ROOM.to_owned(),
            event_id: "$2".to_owned(),
        }],
    );
    apply(
        &mut index,
        vec![
            Change::Edit(edit("$e2", "$2", ALICE, 4, "taken back zqxlateedit")),
            Change::Reaction(reaction("$r2", "$2", BOB, 4, "🎉")),
        ],
    );
    let kept = |table: &str| {
        index
            .conn
            .query_row(
                &format!("SELECT COUNT(*) FROM {table} WHERE target = '$2'"),
                [],
                |r| r.get::<_, i64>(0),
            )
            .unwrap()
    };
    assert_eq!((kept("edits"), kept("reactions")), (0, 0));
    assert_eq!(find(&index, filter("zqxlateedit")), Vec::<String>::new());
}

#[test]
fn results_carry_their_reactions() {
    let mut index = Index::in_memory().unwrap();
    let mut changes = vec![Change::Message(message("$1", ROOM, ALICE, 1, "hello"))];
    for (n, key) in ["a", "b", "b", "c", "c", "c", "d", "d", "d", "d"]
        .iter()
        .enumerate()
    {
        changes.push(Change::Reaction(reaction(
            &format!("$r{n}"),
            "$1",
            &format!("@u{n}:example.org"),
            10 + n as u64,
            key,
        )));
    }
    apply(&mut index, changes);
    let page = |index: &Index, keys: Vec<String>| {
        let mut filter = filter("hello");
        if !keys.is_empty() {
            filter.reactions = vec![ReactionPredicate { keys, sender: None }];
        }
        index
            .search(&SearchParams {
                filter,
                order: SearchOrder::Newest,
                limit: 10,
                cursor: None,
            })
            .unwrap()
            .results
            .remove(0)
            .reactions
            .into_iter()
            .map(|r| (r.key, r.count))
            .collect::<Vec<_>>()
    };
    assert_eq!(
        page(&index, Vec::new()),
        vec![("d".into(), 4), ("c".into(), 3), ("b".into(), 2)]
    );
    assert_eq!(
        page(&index, vec!["a".to_owned()]),
        vec![
            ("d".into(), 4),
            ("c".into(), 3),
            ("b".into(), 2),
            ("a".into(), 1)
        ]
    );
    // A redacted reaction no longer counts.
    apply(
        &mut index,
        vec![Change::Redaction {
            room_id: ROOM.to_owned(),
            event_id: "$r9".to_owned(),
        }],
    );
    assert_eq!(page(&index, Vec::new())[0], ("d".into(), 3));
}

#[test]
fn suggestions_and_custom_emoji() {
    let mut index = Index::in_memory().unwrap();
    let mut link = message("$1", ROOM, ALICE, 1, "x");
    link.body.domains = vec!["matrix.org".to_owned()];
    let mut elsewhere = message("$3", OTHER, ALICE, 9, "z");
    elsewhere.body.mentioned = vec![BOB.to_owned()];
    let mut custom = reaction("$r1", "$1", BOB, 5, "mxc://example.org/party");
    custom.shortcode = Some("PartyParrot".to_owned());
    let mut again = reaction("$r2", "$1", ALICE, 6, "mxc://example.org/party");
    again.shortcode = Some("partyparrot".to_owned());
    apply(
        &mut index,
        vec![
            Change::Message(link),
            Change::Message(message("$2", ROOM, BOB, 2, "y")),
            Change::Message(elsewhere),
            Change::Reaction(custom),
            Change::Reaction(again),
        ],
    );
    let people = |kind, rooms: &[&str], limit| {
        let rooms: Vec<String> = rooms.iter().map(|room| (*room).to_owned()).collect();
        let found = index.people(kind, &rooms, limit).unwrap();
        found
            .into_iter()
            .map(|one| (one.user_id, one.room_id, one.ts))
            .collect::<Vec<_>>()
    };
    let seen = |user: &str, room: &str, ts| (user.to_owned(), room.to_owned(), ts);
    let both = [ROOM, OTHER];
    assert_eq!(
        people(SuggestKind::Senders, &[ROOM], None),
        [seen(BOB, ROOM, 2), seen(ALICE, ROOM, 1)]
    );
    // Each once, where they were last.
    assert_eq!(
        people(SuggestKind::Senders, &both, None),
        [seen(ALICE, OTHER, 9), seen(BOB, ROOM, 2)]
    );
    assert_eq!(
        people(SuggestKind::Senders, &both, Some(1)),
        [seen(ALICE, OTHER, 9)]
    );
    assert_eq!(
        people(SuggestKind::Mentioned, &both, None),
        [seen(BOB, OTHER, 9)]
    );
    assert_eq!(
        people(SuggestKind::ReactionSenders, &both, None),
        [seen(ALICE, ROOM, 6), seen(BOB, ROOM, 5)]
    );
    assert!(people(SuggestKind::Senders, &[], None).is_empty());
    let domains = |query: &str| index.domains(&[ROOM.to_owned()], query, 10).unwrap();
    assert_eq!(domains("MATRIX"), ids(&["matrix.org"]));
    assert_eq!(domains(""), ids(&["matrix.org"]));
    assert_eq!(domains("%"), Vec::<String>::new());
    let emoji_in = |index: &Index, rooms: &[&str]| {
        let rooms: Vec<String> = rooms.iter().map(|room| (*room).to_owned()).collect();
        index
            .emoji(
                &EmojiParams {
                    rooms: Vec::new(),
                    query: "parrot".to_owned(),
                    limit: 10,
                },
                &rooms,
            )
            .unwrap()
    };
    // Only what was reacted with in the rooms the account is in.
    assert!(emoji_in(&index, &[OTHER]).is_empty());
    assert!(emoji_in(&index, &[]).is_empty());
    let emoji = emoji_in(&index, &[ROOM, OTHER]);
    assert_eq!(emoji.len(), 1);
    assert_eq!(emoji[0].uses, 2);
    assert_eq!(emoji[0].shortcode, "partyparrot");
    apply(
        &mut index,
        vec![Change::Redaction {
            room_id: ROOM.to_owned(),
            event_id: "$1".to_owned(),
        }],
    );
    assert!(emoji_in(&index, &[ROOM]).is_empty());
}

#[test]
fn a_picked_room_walks_back_then_fills_what_syncs_skip() {
    let mut index = Index::in_memory().unwrap();
    index.pick(ROOM, true).unwrap();
    // No head yet: the walk back starts at the newest event.
    assert_eq!(
        index.next_job(0).unwrap(),
        Some(Job::Back {
            room_id: ROOM.to_owned(),
            token: None,
            epoch: 1,
        })
    );
    index
        .apply(
            &[Change::Message(message(
                "$9", ROOM, ALICE, 9_000_000, "new",
            ))],
            &[Head {
                room_id: ROOM.to_owned(),
                event_id: "$9".to_owned(),
                ts: 9_000_000,
            }],
            Some(&Progress::Back {
                room_id: ROOM.to_owned(),
                token: Some("t1".to_owned()),
                done: false,
                epoch: 1,
                from: None,
            }),
        )
        .unwrap();
    assert_eq!(
        index.state().unwrap().rooms[0].history,
        HistoryState::Fetching
    );
    // A sync skipped messages: the stretch from its token back to the head
    // comes before the walk back.
    index.add_gap(ROOM, Some("s5"), &[]).unwrap();
    let Some(Job::Gap {
        id,
        token,
        stop_event,
        ..
    }) = index.next_job(0).unwrap()
    else {
        panic!("a stretch to fill");
    };
    assert_eq!(token.as_deref(), Some("s5"));
    assert_eq!(stop_event, "$9");
    index
        .apply(
            &[],
            &[],
            Some(&Progress::Gap {
                id,
                token: None,
                done: true,
                epoch: 1,
            }),
        )
        .unwrap();
    // A failure puts the room off until its retry.
    index
        .handle(Op::JobFailed {
            room_id: ROOM.to_owned(),
            error: "timeout".to_owned(),
            retry_at: 100,
            refused: false,
            gap: None,
        })
        .unwrap();
    assert_eq!(index.next_job(50).unwrap(), None);
    assert_eq!(index.next_retry().unwrap(), Some(100));
    assert_eq!(
        index.state().unwrap().rooms[0].history,
        HistoryState::Retrying
    );
    assert_eq!(
        index.next_job(100).unwrap(),
        Some(Job::Back {
            room_id: ROOM.to_owned(),
            token: Some("t1".to_owned()),
            epoch: 1,
        })
    );
    index
        .apply(
            &[],
            &[],
            Some(&Progress::Back {
                room_id: ROOM.to_owned(),
                token: None,
                done: true,
                epoch: 1,
                from: None,
            }),
        )
        .unwrap();
    assert_eq!(index.next_job(1000).unwrap(), None);
    let room = &index.state().unwrap().rooms[0];
    assert_eq!(room.history, HistoryState::Complete);
    assert_eq!(room.messages, 1);
    // Taken back and picked again: what came meanwhile is fetched.
    index.pick(ROOM, false).unwrap();
    assert_eq!(
        index.state().unwrap().rooms[0].history,
        HistoryState::NotPicked
    );
    index.pick(ROOM, true).unwrap();
    assert!(matches!(
        index.next_job(1000).unwrap(),
        Some(Job::Gap { token: None, .. })
    ));
    // Picking again while that is pending adds nothing.
    index.pick(ROOM, true).unwrap();
    assert_eq!(
        index
            .conn
            .query_row("SELECT COUNT(*) FROM gaps", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        1
    );
}

#[test]
fn sealed_events_wait_for_their_keys() {
    let mut index = Index::in_memory().unwrap();
    let sealed = |id: &str, session: &str| Sealed {
        event_id: id.to_owned(),
        room_id: ROOM.to_owned(),
        session_id: session.to_owned(),
        ts: 1,
        raw: "{}".to_owned(),
    };
    apply(
        &mut index,
        vec![
            Change::Sealed(sealed("$1", "s1")),
            Change::Sealed(sealed("$2", "s2")),
        ],
    );
    assert_eq!(index.state().unwrap().rooms[0].waiting_for_keys, 2);
    let of = index.sealed_of(&["s1".to_owned()], None, 0).unwrap();
    assert_eq!(of.len(), 1);
    assert_eq!(of[0].event_id, "$1");
    // Read at last: it is a message and waits no more.
    apply(
        &mut index,
        vec![Change::Message(message("$1", ROOM, ALICE, 1, "finally"))],
    );
    assert_eq!(index.sealed_to_retry(10).unwrap().len(), 1);
    // Already in: sealed again (seen again in a sync) changes nothing.
    apply(&mut index, vec![Change::Sealed(sealed("$1", "s1"))]);
    assert_eq!(index.sealed_to_retry(10).unwrap().len(), 1);
    index
        .handle(Op::SealedTried {
            events: vec![SealedRef {
                room_id: ROOM.to_owned(),
                event_id: "$2".to_owned(),
            }],
            at: 0,
        })
        .unwrap();
    apply(
        &mut index,
        vec![Change::Unsealed {
            room_id: ROOM.to_owned(),
            event_id: "$2".to_owned(),
        }],
    );
    assert!(index.sealed_to_retry(10).unwrap().is_empty());
}

#[test]
fn letting_a_sealed_event_go_names_its_room() {
    let mut index = Index::in_memory().unwrap();
    apply(
        &mut index,
        vec![Change::Sealed(Sealed {
            event_id: "$1".to_owned(),
            room_id: ROOM.to_owned(),
            session_id: "s".to_owned(),
            ts: 1,
            raw: "{}".to_owned(),
        })],
    );
    let tries = |index: &Index| -> i64 {
        index
            .conn
            .query_row("SELECT tries FROM sealed", [], |r| r.get(0))
            .unwrap()
    };
    // Another room's event of the same ID is not this one.
    index
        .handle(Op::SealedTried {
            events: vec![SealedRef {
                room_id: OTHER.to_owned(),
                event_id: "$1".to_owned(),
            }],
            at: 5,
        })
        .unwrap();
    assert_eq!(tries(&index), 0);
    index
        .handle(Op::Remove {
            changes: vec![Change::Unsealed {
                room_id: OTHER.to_owned(),
                event_id: "$1".to_owned(),
            }],
        })
        .unwrap();
    apply(
        &mut index,
        vec![Change::Unsealed {
            room_id: OTHER.to_owned(),
            event_id: "$1".to_owned(),
        }],
    );
    assert_eq!(index.sealed_to_retry(10).unwrap().len(), 1);
    // Nor does another room's message of that ID, or its redaction.
    apply(
        &mut index,
        vec![
            Change::Message(message("$1", OTHER, BOB, 2, "elsewhere")),
            Change::Redaction {
                room_id: OTHER.to_owned(),
                event_id: "$1".to_owned(),
            },
        ],
    );
    assert_eq!(index.sealed_to_retry(10).unwrap().len(), 1);
    // Its own room's lets it go, even with indexing off.
    index.handle(Op::SetEnabled(false)).unwrap();
    apply(
        &mut index,
        vec![Change::Unsealed {
            room_id: ROOM.to_owned(),
            event_id: "$1".to_owned(),
        }],
    );
    assert!(index.sealed_to_retry(10).unwrap().is_empty());
}

#[test]
fn sealed_events_wait_a_while_and_come_a_page_at_a_time() {
    let mut index = Index::in_memory().unwrap();
    let sealed = |id: &str, ts: u64| {
        Change::Sealed(Sealed {
            event_id: id.to_owned(),
            room_id: ROOM.to_owned(),
            session_id: "s".to_owned(),
            ts,
            raw: "{}".to_owned(),
        })
    };
    apply(
        &mut index,
        (1..=5).map(|n| sealed(&format!("$e{n}"), n)).collect(),
    );
    let session = ["s".to_owned()];
    let first = index.sealed_of(&session, None, 2).unwrap();
    let second = index
        .sealed_of(&session, Some(&first[1].event_id), 2)
        .unwrap();
    let third = index
        .sealed_of(&session, Some(&second[1].event_id), 2)
        .unwrap();
    let ids_of = |page: &[Sealed]| page.iter().map(|s| s.event_id.clone()).collect::<Vec<_>>();
    assert_eq!(ids_of(&first), ids(&["$e1", "$e2"]));
    assert_eq!(ids_of(&second), ids(&["$e3", "$e4"]));
    assert_eq!(ids_of(&third), ids(&["$e5"]));

    // One waited past the limit: it goes. Of the rest, the newest stay.
    index
        .conn
        .execute("UPDATE sealed SET stored = 0 WHERE event_id = '$e5'", [])
        .unwrap();
    index.prune_sealed_past(1_000_000, 2).unwrap();
    assert_eq!(
        ids_of(&index.sealed_to_retry(10).unwrap()),
        ids(&["$e4", "$e3"])
    );
    // The limits as they are let both stay.
    index.handle(Op::SealedToRetry { limit: 10 }).unwrap();
    assert_eq!(index.sealed_to_retry(10).unwrap().len(), 2);
}

/// A room whose history is fetched is not shown complete once sealed
/// events of it were let go unread; deleting its index starts it afresh.
#[test]
fn a_room_that_let_sealed_events_go_is_not_complete() {
    let mut index = Index::in_memory().unwrap();
    index.pick(ROOM, true).unwrap();
    index
        .conn
        .execute("UPDATE rooms SET back_state = 2 WHERE room_id = ?1", [ROOM])
        .unwrap();
    let sealed = |id: &str, ts: u64| {
        Change::Sealed(Sealed {
            event_id: id.to_owned(),
            room_id: ROOM.to_owned(),
            session_id: "s".to_owned(),
            ts,
            raw: "{}".to_owned(),
        })
    };
    apply(
        &mut index,
        (1..=4).map(|n| sealed(&format!("$e{n}"), n)).collect(),
    );
    assert_eq!(index_room(&index).history, HistoryState::Complete);
    assert_eq!(index_room(&index).missing, 0);
    // One waited too long, and one is past the most that wait.
    index
        .conn
        .execute("UPDATE sealed SET stored = 0 WHERE event_id = '$e4'", [])
        .unwrap();
    index.prune_sealed_past(1_000_000, 2).unwrap();
    assert_eq!(index_room(&index).history, HistoryState::Incomplete);
    assert_eq!(index_room(&index).missing, 2);
    assert_eq!(index_room(&index).waiting_for_keys, 2);
    // Deleted and picked again, it is fetched afresh.
    index.forget(ROOM, false).unwrap();
    index.pick(ROOM, true).unwrap();
    assert_eq!(index_room(&index).missing, 0);
    assert_eq!(index_room(&index).history, HistoryState::Fetching);
}

fn index_room(index: &Index) -> IndexedRoom {
    index
        .state()
        .unwrap()
        .rooms
        .into_iter()
        .find(|room| room.room_id == ROOM)
        .expect("the room")
}

/// Sealed events that waited too long go whatever is asked of the index,
/// even if no key ever comes to have them retried.
#[test]
fn sealed_events_are_pruned_without_key_traffic() {
    let mut index = Index::in_memory().unwrap();
    apply(
        &mut index,
        vec![Change::Sealed(Sealed {
            event_id: "$old".to_owned(),
            room_id: ROOM.to_owned(),
            session_id: "s".to_owned(),
            ts: 1,
            raw: "{}".to_owned(),
        })],
    );
    index
        .conn
        .execute("UPDATE sealed SET stored = 0", [])
        .unwrap();
    for _ in 0..PRUNE_EVERY {
        index.handle(Op::State).unwrap();
    }
    let count: i64 = index
        .conn
        .query_row("SELECT COUNT(*) FROM sealed", [], |r| r.get(0))
        .unwrap();
    assert_eq!(count, 0);
    assert_eq!(index_room(&index).missing, 1);
}

/// Requests a worker that went away may have written are asked again of
/// the next one: each changes nothing the second time.
#[test]
fn a_request_asked_twice_counts_once() {
    let mut index = Index::in_memory().unwrap();
    index.pick(ROOM, true).unwrap();
    let changes = vec![
        Change::Message(message("$1", ROOM, ALICE, 1, "once")),
        Change::Edit(edit("$2", "$1", ALICE, 2, "once edited")),
        Change::Reaction(reaction("$3", "$1", BOB, 3, "👍")),
        Change::Sealed(Sealed {
            event_id: "$4".to_owned(),
            room_id: ROOM.to_owned(),
            session_id: "s".to_owned(),
            ts: 4,
            raw: "{}".to_owned(),
        }),
    ];
    let heads = vec![Head {
        room_id: ROOM.to_owned(),
        event_id: "$1".to_owned(),
        ts: 1,
    }];
    for _ in 0..2 {
        index
            .handle(Op::Apply {
                changes: changes.clone(),
                heads: heads.clone(),
                progress: None,
                joined: Vec::new(),
                seen: u64::MAX,
                choice: None,
            })
            .unwrap();
    }
    assert_eq!(find(&index, filter("once")), ids(&["$1"]));
    let count =
        |index: &Index, sql: &str| -> i64 { index.conn.query_row(sql, [], |r| r.get(0)).unwrap() };
    assert_eq!(count(&index, "SELECT COUNT(*) FROM reactions"), 1);
    assert_eq!(count(&index, "SELECT COUNT(*) FROM edits"), 1);
    assert_eq!(count(&index, "SELECT COUNT(*) FROM sealed"), 1);

    for op in [
        Op::AddGap {
            room_id: ROOM.to_owned(),
            token: Some("t1".to_owned()),
            brought: Vec::new(),
        },
        Op::SealedTried {
            events: vec![SealedRef {
                room_id: ROOM.to_owned(),
                event_id: "$4".to_owned(),
            }],
            at: 1000,
        },
        Op::JobFailed {
            room_id: ROOM.to_owned(),
            error: "no".to_owned(),
            retry_at: 2000,
            refused: false,
            gap: None,
        },
    ] {
        index.handle(op.clone()).unwrap();
        index.handle(op).unwrap();
    }
    assert_eq!(
        count(&index, "SELECT COUNT(*) FROM gaps WHERE token = 't1'"),
        1
    );
    assert_eq!(count(&index, "SELECT tries FROM sealed"), 1);
    assert_eq!(count(&index, "SELECT failures FROM rooms"), 1);
    let room = index_room(&index);
    assert_eq!(room.history, HistoryState::Retrying);
    assert_eq!(room.progress.failures, 1);
    assert_eq!(room.progress.retry_at, Some(2000));
    assert_eq!(room.progress.head_event.as_deref(), Some("$1"));
    assert_eq!(room.progress.head_ts, Some(1));
    assert_eq!(room.progress.pending_gaps, 1);
    let gap = room.progress.next_gap.unwrap();
    assert_eq!(gap.stop_event, "$1");
    assert_eq!(gap.token.as_deref(), Some("t1"));
}

#[test]
fn forget_reset_and_the_switch() {
    let mut index = Index::in_memory().unwrap();
    index.pick(ROOM, true).unwrap();
    apply(
        &mut index,
        vec![
            Change::Message(message("$1", ROOM, ALICE, 1, "one")),
            Change::Message(message("$2", OTHER, ALICE, 2, "two")),
        ],
    );
    assert!(index.enabled().unwrap());
    index.handle(Op::SetEnabled(false)).unwrap();
    assert!(!index.state().unwrap().enabled);
    index.forget(OTHER, false).unwrap();
    assert_eq!(find(&index, filter("")), ids(&["$1"]));
    index.reset(true).unwrap();
    assert_eq!(find(&index, filter("")), Vec::<String>::new());
    assert_eq!(index.picked().unwrap(), ids(&[ROOM]));
    // Indexing stays off after a reset.
    assert!(!index.enabled().unwrap());
    index.reset(false).unwrap();
    assert!(index.picked().unwrap().is_empty());
    // The words of removed messages are gone too.
    index.handle(Op::SetEnabled(true)).unwrap();
    apply(
        &mut index,
        vec![Change::Message(message("$3", ROOM, ALICE, 3, "three"))],
    );
    assert_eq!(find(&index, filter("one")), Vec::<String>::new());
    assert_eq!(find(&index, filter("three")), ids(&["$3"]));
}

#[test]
fn the_stored_choice_counts_only_until_one_is_made() {
    let mut index = Index::in_memory().unwrap();
    assert!(!index.state().unwrap().settled);
    index.handle(Op::SetDefault(false)).unwrap();
    let state = index.state().unwrap();
    assert!(state.settled && !state.enabled);
    // A choice made stays, whatever default comes after it.
    index.handle(Op::SetDefault(true)).unwrap();
    assert!(!index.enabled().unwrap());
    index.handle(Op::SetEnabled(true)).unwrap();
    index.handle(Op::SetDefault(false)).unwrap();
    assert!(index.enabled().unwrap());
    // A reset keeps it.
    index.reset(false).unwrap();
    assert!(index.state().unwrap().settled);
}

#[test]
fn the_file_opens_again() {
    let dir = std::env::temp_dir().join(format!("dirac-index-test-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("search.sqlite3");
    {
        let mut index = Index::open(&path, Journal::Wal).unwrap();
        apply(
            &mut index,
            vec![Change::Message(message("$1", ROOM, ALICE, 1, "kept"))],
        );
    }
    let index = Index::open(&path, Journal::Wal).unwrap();
    assert_eq!(find(&index, filter("kept")), ids(&["$1"]));
    drop(index);
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn a_redaction_counts_in_its_own_room_whatever_another_room_redacted() {
    let mut index = Index::in_memory().unwrap();
    apply(
        &mut index,
        vec![
            Change::Redaction {
                room_id: OTHER.to_owned(),
                event_id: "$same".to_owned(),
            },
            Change::Redaction {
                room_id: ROOM.to_owned(),
                event_id: "$same".to_owned(),
            },
        ],
    );
    // The redacted message of the second room comes with its history later.
    apply(
        &mut index,
        vec![Change::Message(message(
            "$same",
            ROOM,
            BOB,
            5,
            "never again",
        ))],
    );
    assert_eq!(find(&index, filter("never")), Vec::<String>::new());
}

#[test]
fn an_index_of_an_earlier_schema_is_made_again() {
    let dir = std::env::temp_dir().join(format!("dirac-index-earlier-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("search.sqlite3");
    {
        let mut index = Index::open(&path, Journal::Wal).unwrap();
        assert!(index.claim("@owner:test DEVICE").unwrap());
        index.handle(Op::SetEnabled(false)).unwrap();
        index
            .handle(Op::Pick {
                room_id: ROOM.to_owned(),
                picked: true,
            })
            .unwrap();
        apply(
            &mut index,
            vec![Change::Message(message(
                "$1",
                ROOM,
                BOB,
                1,
                "old zqxearliermark",
            ))],
        );
        // As a development build left it.
        index
            .conn
            .execute_batch("DROP TABLE cuts; PRAGMA user_version = 3;")
            .unwrap();
    }
    let mut index = Index::open(&path, Journal::Wal).unwrap();
    // Nothing of what it held, but whose it is, the choice and the picks.
    assert_eq!(find(&index, filter("zqxearliermark")), Vec::<String>::new());
    assert!(!on_disk(&path, "zqxearliermark"));
    assert!(index.claim("@owner:test DEVICE").unwrap());
    assert!(index.settled().unwrap());
    let state = match index.handle(Op::State).unwrap() {
        Reply::State(state) => state,
        other => panic!("{other:?}"),
    };
    assert!(!state.enabled);
    assert_eq!(index.picked().unwrap(), vec![ROOM.to_owned()]);
    assert!(matches!(
        index.next_job(0).unwrap(),
        Some(Job::Back { token: None, .. })
    ));
    drop(index);
    std::fs::remove_dir_all(&dir).unwrap();
}

/// Only a file SQLite cannot read is told as unreadable: a failure to
/// open that says nothing about what is stored is not.
#[test]
fn only_a_file_that_cannot_be_read_is_told_as_unreadable() {
    let dir = std::env::temp_dir().join(format!("dirac-index-unreadable-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    // Not a database at all.
    let garbage = dir.join("garbage.sqlite3");
    std::fs::write(&garbage, b"not an index at all ".repeat(400)).unwrap();
    let error = Index::open(&garbage, Journal::Wal).err().expect("refused");
    assert!(error.to_string().contains(crate::UNREADABLE), "{error}");
    // A database whose pages were overwritten after its header.
    let damaged = dir.join("damaged.sqlite3");
    {
        let mut index = Index::open(&damaged, Journal::Truncate).unwrap();
        apply(
            &mut index,
            vec![Change::Message(message("$1", ROOM, BOB, 1, "kept words"))],
        );
    }
    let mut bytes = std::fs::read(&damaged).unwrap();
    for byte in &mut bytes[100..] {
        *byte = 0xa5;
    }
    std::fs::write(&damaged, &bytes).unwrap();
    let error = Index::open(&damaged, Journal::Truncate)
        .err()
        .expect("refused");
    assert!(error.to_string().contains(crate::UNREADABLE), "{error}");
    // Nothing there to open: the file was never read.
    let absent = dir.join("no-such-folder").join("search.sqlite3");
    let error = Index::open(&absent, Journal::Wal).err().expect("refused");
    assert!(!error.to_string().contains(crate::UNREADABLE), "{error}");
    // One a newer version wrote can be read, by that version.
    let newer = dir.join("newer.sqlite3");
    {
        let index = Index::open(&newer, Journal::Truncate).unwrap();
        index
            .conn
            .execute_batch(&format!("PRAGMA user_version = {}", super::SCHEMA + 1))
            .unwrap();
    }
    let error = Index::open(&newer, Journal::Wal).err().expect("refused");
    assert!(error.to_string().contains(crate::NEWER), "{error}");
    assert!(!error.to_string().contains(crate::UNREADABLE), "{error}");
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn an_index_from_a_newer_version_is_left_alone() {
    let dir = std::env::temp_dir().join(format!("dirac-index-newer-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("search.sqlite3");
    // Written without a log, as a newer version might.
    {
        let mut index = Index::open(&path, Journal::Truncate).unwrap();
        apply(
            &mut index,
            vec![Change::Message(message("$1", ROOM, BOB, 1, "kept words"))],
        );
        index
            .conn
            .execute_batch(&format!("PRAGMA user_version = {}", super::SCHEMA + 1))
            .unwrap();
    }
    let before = std::fs::read(&path).unwrap();
    let error = Index::open(&path, Journal::Wal).err().expect("refused");
    assert!(error.to_string().contains(crate::NEWER), "{error}");
    // Not a byte of it changed: not even its journal mode (bytes 18 and 19
    // of the header), which is set only after the version is checked.
    assert_eq!(std::fs::read(&path).unwrap(), before);
    // Still the newer version's, with what it had.
    let conn = rusqlite::Connection::open(&path).unwrap();
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(version, super::SCHEMA + 1);
    let count: i64 = conn
        .query_row("SELECT COUNT(*) FROM messages", [], |r| r.get(0))
        .unwrap();
    assert_eq!(count, 1);
    drop(conn);
    // The version that wrote it opens it again, and finds what it had.
    rusqlite::Connection::open(&path)
        .unwrap()
        .execute_batch(&format!("PRAGMA user_version = {}", super::SCHEMA))
        .unwrap();
    let index = Index::open(&path, Journal::Wal).unwrap();
    assert_eq!(find(&index, filter("kept words")), ids(&["$1"]));
    drop(index);
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn a_full_disk_fails_writes_and_keeps_what_the_index_has() {
    let dir = std::env::temp_dir().join(format!("dirac-index-full-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("search.sqlite3");
    let mut index = Index::open(&path, Journal::Wal).unwrap();
    apply(
        &mut index,
        vec![Change::Message(message("$1", ROOM, BOB, 1, "kept words"))],
    );
    // No room for one more page, as on a full disk.
    index
        .conn
        .execute_batch("PRAGMA wal_checkpoint(TRUNCATE)")
        .unwrap();
    let pages: i64 = index
        .conn
        .query_row("PRAGMA page_count", [], |r| r.get(0))
        .unwrap();
    index
        .conn
        .execute_batch(&format!("PRAGMA max_page_count = {pages}"))
        .unwrap();
    let many: Vec<Change> = (0..500)
        .map(|i| {
            Change::Message(message(
                &format!("$m{i}"),
                ROOM,
                BOB,
                10 + i,
                &format!("more words {i:0>200}"),
            ))
        })
        .collect();
    let written = index.handle(Op::Apply {
        changes: many,
        heads: Vec::new(),
        progress: None,
        joined: Vec::new(),
        seen: u64::MAX,
        choice: None,
    });
    assert!(written.is_err(), "a write past the limit went through");
    // Nothing of the batch, all of what was there, and searches answer.
    assert_eq!(find(&index, filter("more")), Vec::<String>::new());
    assert_eq!(find(&index, filter("kept")), ids(&["$1"]));
    // Once there is room again, writes go through.
    index
        .conn
        .execute_batch("PRAGMA max_page_count = 1073741823")
        .unwrap();
    apply(
        &mut index,
        vec![Change::Message(message("$2", ROOM, BOB, 2, "kept again"))],
    );
    assert_eq!(find(&index, filter("kept")).len(), 2);
    drop(index);
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn a_removal_goes_through_whatever_else_holds() {
    let mut index = Index::in_memory().unwrap();
    apply(
        &mut index,
        vec![
            Change::Message(message("$left", ROOM, BOB, 1, "gone after leaving")),
            Change::Message(message("$reset", OTHER, BOB, 2, "gone after a reset")),
        ],
    );
    // The room is left (a cut), and indexing is off.
    index
        .handle(Op::Leave {
            room_id: ROOM.to_owned(),
            forget: false,
        })
        .unwrap();
    index.handle(Op::SetEnabled(false)).unwrap();
    index
        .handle(Op::Remove {
            changes: vec![
                Change::Redaction {
                    room_id: ROOM.to_owned(),
                    event_id: "$left".to_owned(),
                },
                Change::Redaction {
                    room_id: OTHER.to_owned(),
                    event_id: "$reset".to_owned(),
                },
                // Not a removal: ignored.
                Change::Message(message("$new", OTHER, BOB, 3, "never added")),
            ],
        })
        .unwrap();
    assert_eq!(find(&index, filter("gone")), Vec::<String>::new());
    assert_eq!(find(&index, filter("never")), Vec::<String>::new());
}

#[test]
fn a_room_left_and_joined_again_takes_text_in_the_syncs_order() {
    let mut index = Index::in_memory().unwrap();
    let cuts = |index: &mut Index| match index.handle(Op::Cuts).unwrap() {
        Reply::Count(cut) => cut,
        other => panic!("{other:?}"),
    };
    let sync = |id: &str, text: &str, joined: &[&str], seen: u64| Op::Apply {
        changes: vec![Change::Message(message(id, ROOM, BOB, 1, text))],
        heads: Vec::new(),
        progress: None,
        joined: joined.iter().map(|room| (*room).to_owned()).collect(),
        seen,
        choice: None,
    };
    // Two syncs wait: one that leaves the room, one that joins it again.
    // The second was received before the first was written.
    let received = cuts(&mut index);
    index
        .handle(Op::Leave {
            room_id: ROOM.to_owned(),
            forget: false,
        })
        .unwrap();
    assert!(matches!(index.handle(Op::Closed).unwrap(), Reply::Rooms(rooms) if rooms == [ROOM]));
    index
        .handle(sync("$back", "back again", &[ROOM], received))
        .unwrap();
    assert_eq!(find(&index, filter("again")), ids(&["$back"]));
    assert!(matches!(index.handle(Op::Closed).unwrap(), Reply::Rooms(rooms) if rooms.is_empty()));

    // A join that brings no event opens the room as well.
    index
        .handle(Op::Leave {
            room_id: ROOM.to_owned(),
            forget: false,
        })
        .unwrap();
    let received = cuts(&mut index);
    index
        .handle(Op::Apply {
            changes: Vec::new(),
            heads: Vec::new(),
            progress: None,
            joined: vec![ROOM.to_owned()],
            seen: received,
            choice: None,
        })
        .unwrap();
    index
        .handle(sync("$later", "later again", &[], received))
        .unwrap();
    assert_eq!(find(&index, filter("again")), ids(&["$later", "$back"]));

    // A room deleted from the index after a sync was received takes
    // nothing of it: no text, no word that the account is in it.
    let received = cuts(&mut index);
    index
        .handle(Op::Forget {
            room_id: ROOM.to_owned(),
        })
        .unwrap();
    index
        .handle(sync("$stale", "stale again", &[ROOM], received))
        .unwrap();
    assert_eq!(find(&index, filter("again")), Vec::<String>::new());
}

/// A gap a limited sync left in a picked room outlasts a leave: joined and
/// picked again, the room's next job is still that gap, not only the
/// stretch from its newest event.
#[test]
fn a_gap_outlasts_a_leave_and_is_fetched_once_picked_again() {
    let mut index = Index::in_memory().unwrap();
    index.pick(ROOM, true).unwrap();
    index
        .handle(Op::Apply {
            changes: vec![Change::Message(message("$1", ROOM, BOB, 1, "before"))],
            heads: vec![Head {
                room_id: ROOM.to_owned(),
                event_id: "$1".to_owned(),
                ts: 1,
            }],
            progress: None,
            joined: Vec::new(),
            seen: u64::MAX,
            choice: None,
        })
        .unwrap();
    assert_eq!(
        index_room(&index).progress.head_event.as_deref(),
        Some("$1")
    );
    index
        .handle(Op::AddGap {
            room_id: ROOM.to_owned(),
            token: Some("skipped".to_owned()),
            brought: Vec::new(),
        })
        .unwrap();
    assert_eq!(index_room(&index).progress.pending_gaps, 1);
    index
        .handle(Op::Leave {
            room_id: ROOM.to_owned(),
            forget: false,
        })
        .unwrap();
    assert!(matches!(
        index.handle(Op::NextJob { now: 0 }).unwrap(),
        Reply::Job(None)
    ));
    index
        .handle(Op::Reopen {
            room_id: ROOM.to_owned(),
        })
        .unwrap();
    index.pick(ROOM, true).unwrap();
    let mut tokens = Vec::new();
    for _ in 0..3 {
        if let Reply::Job(Some(Job::Gap { id, token, .. })) =
            index.handle(Op::NextJob { now: 0 }).unwrap()
        {
            tokens.push(token);
            let tx = index.conn.transaction().unwrap();
            tx.execute("DELETE FROM gaps WHERE id = ?1", [id]).unwrap();
            tx.commit().unwrap();
        }
    }
    assert!(
        tokens.contains(&Some("skipped".to_owned())),
        "the gap was lost with the leave: {tokens:?}"
    );
}

#[test]
fn a_head_moves_only_where_its_changes_could_go() {
    let mut index = Index::in_memory().unwrap();
    let head_of = |index: &Index| -> Option<String> {
        index
            .conn
            .query_row(
                "SELECT head_event FROM rooms WHERE room_id = ?1",
                [ROOM],
                |r| r.get(0),
            )
            .unwrap()
    };
    let heads = |id: &str, seen: u64| Op::Apply {
        changes: Vec::new(),
        heads: vec![Head {
            room_id: ROOM.to_owned(),
            event_id: id.to_owned(),
            ts: 10,
        }],
        progress: None,
        joined: Vec::new(),
        seen,
        choice: None,
    };
    index.pick(ROOM, true).unwrap();
    let received = match index.handle(Op::Cuts).unwrap() {
        Reply::Count(cut) => cut,
        other => panic!("{other:?}"),
    };
    // Deleted and picked again after the sync was received: its head is
    // from before.
    index
        .handle(Op::Forget {
            room_id: ROOM.to_owned(),
        })
        .unwrap();
    index.pick(ROOM, true).unwrap();
    index.handle(heads("$old", received)).unwrap();
    assert_eq!(head_of(&index), None);
    let now = received + 1;
    index.handle(heads("$new", now)).unwrap();
    assert_eq!(head_of(&index).as_deref(), Some("$new"));
    // Not while indexing is off: what came meanwhile is fetched from the
    // head once it is on again.
    index.handle(Op::SetEnabled(false)).unwrap();
    index.handle(heads("$off", now)).unwrap();
    assert_eq!(head_of(&index).as_deref(), Some("$new"));
}

#[test]
fn sealed_events_a_departure_lets_go_count_as_missing() {
    let mut index = Index::in_memory().unwrap();
    index.pick(ROOM, true).unwrap();
    apply(
        &mut index,
        vec![Change::Sealed(Sealed {
            event_id: "$sealed".to_owned(),
            room_id: ROOM.to_owned(),
            session_id: "s".to_owned(),
            ts: 1,
            raw: "{}".to_owned(),
        })],
    );
    index
        .handle(Op::Leave {
            room_id: ROOM.to_owned(),
            forget: false,
        })
        .unwrap();
    let missing: i64 = index
        .conn
        .query_row(
            "SELECT missing FROM rooms WHERE room_id = ?1",
            [ROOM],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(missing, 1);
}

#[test]
fn the_cut_counter_does_not_wrap() {
    let mut index = Index::in_memory().unwrap();
    index
        .set_meta("cut_seq", &(i64::MAX as u64).to_string())
        .unwrap();
    assert!(
        index
            .handle(Op::Forget {
                room_id: ROOM.to_owned(),
            })
            .is_err()
    );
    assert!(matches!(index.handle(Op::Cuts).unwrap(), Reply::Count(cut) if cut == i64::MAX as u64));
}

#[test]
fn a_deletion_counts_and_is_written_out_of_the_files_even_when_replayed() {
    let dir = std::env::temp_dir().join(format!("dirac-index-pending-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("search.sqlite3");
    let mut index = Index::open(&path, Journal::Wal).unwrap();
    apply(
        &mut index,
        vec![Change::Message(message("$1", ROOM, BOB, 1, "kept"))],
    );
    let number = |index: &Index, key: &str| index.meta_number(key).unwrap();
    let pending = |index: &Index| index.meta(SCRUB_PENDING).unwrap().is_some();
    // A forget moves the cut, and leaves no mark once its text is out of
    // the files.
    let cut = number(&index, "cut_seq");
    index
        .handle(Op::Leave {
            room_id: ROOM.to_owned(),
            forget: true,
        })
        .unwrap();
    assert_eq!(number(&index, "cut_seq"), cut + 1);
    assert!(!pending(&index));

    // The app stopped after a deletion was written and before its text
    // left the files: the mark is in the same transaction.
    {
        let tx = index.conn.transaction().unwrap();
        mark_removed(&tx).unwrap();
        tx.commit().unwrap();
    }
    assert!(pending(&index));
    // The removal, replayed, deletes nothing more; it is acknowledged
    // only after the files were written over.
    index
        .handle(Op::Remove {
            changes: vec![Change::Redaction {
                room_id: ROOM.to_owned(),
                event_id: "$1".to_owned(),
            }],
        })
        .unwrap();
    assert!(!pending(&index));

    // A mark left behind is taken care of when the index opens.
    {
        let tx = index.conn.transaction().unwrap();
        mark_removed(&tx).unwrap();
        tx.commit().unwrap();
    }
    drop(index);
    let index = Index::open(&path, Journal::Wal).unwrap();
    assert!(!pending(&index));
    drop(index);
    std::fs::remove_dir_all(&dir).unwrap();
}

/// Whether `marker` is anywhere in the bytes of the index's files: the
/// database, its write-ahead log and its journal.
fn on_disk(path: &std::path::Path, marker: &str) -> bool {
    ["", "-wal", "-journal"].iter().any(|suffix| {
        let mut file = path.as_os_str().to_owned();
        file.push(suffix);
        std::fs::read(file)
            .map(|bytes| bytes.windows(marker.len()).any(|w| w == marker.as_bytes()))
            .unwrap_or(false)
    })
}

#[test]
fn deleted_text_leaves_the_files() {
    for journal in [Journal::Wal, Journal::Truncate] {
        let dir = std::env::temp_dir().join(format!(
            "dirac-index-scrub-{}-{journal:?}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("search.sqlite3");
        let mut index = Index::open(&path, journal).unwrap();
        // Enough messages around the markers that pages are shared.
        let filler: Vec<Change> = (0..300)
            .map(|i| {
                Change::Message(message(
                    &format!("$f{i}"),
                    if i % 2 == 0 { ROOM } else { OTHER },
                    BOB,
                    10 + i,
                    "plain filler words",
                ))
            })
            .collect();
        apply(&mut index, filler);
        apply(
            &mut index,
            vec![
                Change::Message(message("$said", ROOM, ALICE, 1_000, "hello zqxbodymark")),
                Change::Edit(edit("$edit", "$said", ALICE, 1_001, "hello zqxeditmark")),
                Change::Message(message("$gone", OTHER, ALICE, 1_002, "bye zqxroommark")),
                Change::Message(message("$last", ROOM, BOB, 1_003, "see zqxresetmark")),
            ],
        );
        for marker in ["zqxbodymark", "zqxeditmark", "zqxroommark", "zqxresetmark"] {
            assert!(on_disk(&path, marker), "{journal:?} {marker} written");
        }

        apply(
            &mut index,
            vec![Change::Redaction {
                room_id: ROOM.to_owned(),
                event_id: "$said".to_owned(),
            }],
        );
        for marker in ["zqxbodymark", "zqxeditmark"] {
            assert!(!on_disk(&path, marker), "{journal:?} {marker} redacted");
        }
        index
            .conn
            .execute("INSERT INTO fts (fts) VALUES ('integrity-check')", [])
            .unwrap();
        assert_eq!(find(&index, filter("hello")), Vec::<String>::new());
        assert_eq!(find(&index, filter("filler")).len(), 100);
        assert!(on_disk(&path, "zqxroommark"), "{journal:?} the rest stays");

        index
            .handle(Op::Forget {
                room_id: OTHER.to_owned(),
            })
            .unwrap();
        assert!(!on_disk(&path, "zqxroommark"), "{journal:?} forgotten");
        assert!(on_disk(&path, "zqxresetmark"), "{journal:?} the rest stays");

        index
            .conn
            .execute("INSERT INTO fts (fts) VALUES ('integrity-check')", [])
            .unwrap();
        index.handle(Op::Reset { keep_picks: true }).unwrap();
        assert!(!on_disk(&path, "zqxresetmark"), "{journal:?} reset");
        drop(index);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}

#[test]
fn a_large_room_deleted_at_once_leaves_no_words() {
    // A room that is a quarter of the index, then one that is half of it,
    // which makes the word index again from what stays.
    for kept in [3, 1] {
        let dir =
            std::env::temp_dir().join(format!("dirac-index-bulk-{}-{kept}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("search.sqlite3");
        let mut index = Index::open(&path, Journal::Wal).unwrap();
        let count = super::BULK_FORGET + 10;
        let changes: Vec<Change> = (0..count * (kept + 1))
            .map(|i| {
                let (room, text) = if i % (kept + 1) == 0 {
                    (OTHER, format!("gone zqxbulk{i}mark"))
                } else {
                    (ROOM, format!("kept words zqxkept{i}mark"))
                };
                let mut message = message(&format!("$b{i}"), room, BOB, 10 + i as u64, &text);
                message.body.mentioned = vec![ALICE.to_owned()];
                Change::Message(message)
            })
            .collect();
        apply(&mut index, changes);
        assert!(on_disk(&path, "zqxbulk0mark"));
        index
            .handle(Op::Forget {
                room_id: OTHER.to_owned(),
            })
            .unwrap();
        let step = kept + 1;
        for i in [0, step, count * step / 2 / step * step, (count - 1) * step] {
            assert!(
                !on_disk(&path, &format!("zqxbulk{i}mark")),
                "{kept}: {i} forgotten"
            );
        }
        index
            .conn
            .execute("INSERT INTO fts (fts) VALUES ('integrity-check')", [])
            .unwrap();
        assert_eq!(find(&index, filter("gone")), Vec::<String>::new());
        assert_eq!(find(&index, filter("kept")).len(), 100);
        assert_eq!(find(&index, filter("zqxkept1mark")), ids(&["$b1"]));
        let mentions: i64 = index
            .conn
            .query_row("SELECT COUNT(*) FROM mentions", [], |r| r.get(0))
            .unwrap();
        assert_eq!(
            mentions as usize,
            count * kept,
            "{kept}: mentions of what stays"
        );
        // Deletes one by one again afterwards.
        apply(
            &mut index,
            vec![
                Change::Message(message("$late", ROOM, BOB, 1, "later zqxlatemark")),
                Change::Redaction {
                    room_id: ROOM.to_owned(),
                    event_id: "$late".to_owned(),
                },
            ],
        );
        let secure: i64 = index
            .conn
            .query_row(
                "SELECT v FROM fts_config WHERE k = 'secure-delete'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(secure, 1);
        assert!(!on_disk(&path, "zqxlatemark"));
        drop(index);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}

#[test]
fn an_index_is_its_owners_alone() {
    let mut index = Index::in_memory().unwrap();
    assert!(
        index.claim("@owner:test DEVICEA").unwrap(),
        "a new index is claimed"
    );
    assert!(index.claim("@owner:test DEVICEA").unwrap());
    assert!(
        !index.claim("@stranger:test DEVICEB").unwrap(),
        "another account's"
    );
    assert!(
        !index.claim("@owner:test DEVICEC").unwrap(),
        "another login's"
    );
    // Destroyed, it is nobody's.
    index.handle(Op::Destroy).unwrap();
    assert!(index.claim("@stranger:test DEVICEB").unwrap());

    // What an index holds that nobody claimed is nobody's to take.
    let mut unowned = Index::in_memory().unwrap();
    apply(
        &mut unowned,
        vec![Change::Message(message(
            "$1",
            ROOM,
            ALICE,
            1,
            "left behind",
        ))],
    );
    assert!(!unowned.claim("@stranger:test DEVICEB").unwrap());
    let mut chosen = Index::in_memory().unwrap();
    chosen.handle(Op::SetEnabled(false)).unwrap();
    assert!(!chosen.claim("@stranger:test DEVICEB").unwrap());
}

#[test]
fn replacing_a_device_preserves_indexed_messages() {
    let dir = std::env::temp_dir().join(format!("dirac-index-rebind-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("search.sqlite3");
    let mut index = Index::open(&path, Journal::Wal).unwrap();
    let previous = "@owner:test FIRST";
    let next = "@owner:test SECOND";
    assert!(index.claim(previous).unwrap());
    apply(
        &mut index,
        vec![
            Change::Message(message("$known", ROOM, ALICE, 1, "lighthouse")),
            Change::Message(message("$other", ROOM, ALICE, 2, "harbor")),
        ],
    );
    let all = filter("");
    let known = filter("lighthouse");
    let before = index.count(&all).unwrap();
    assert_eq!(before, 2);
    assert!(!index.rebind(previous, "@other:test THIRD").unwrap());
    assert!(!index.rebind("@owner:test THIRD", next).unwrap());
    for _ in 0..2 {
        assert_eq!(
            index
                .handle(Op::Rebind {
                    previous: previous.to_owned(),
                    owner: next.to_owned(),
                })
                .unwrap(),
            Reply::Owned(true)
        );
    }
    drop(index);

    let mut index = Index::open(&path, Journal::Wal).unwrap();
    assert!(index.claim(next).unwrap());
    assert!(!index.claim(previous).unwrap());
    assert_eq!(index.count(&all).unwrap(), before);
    assert_eq!(find(&index, known.clone()), ids(&["$known"]));
    assert!(!index.rebind("@other:test ", "@owner:test THIRD").unwrap());
    assert!(index.rebind("@owner:test ", "@owner:test THIRD").unwrap());
    assert_eq!(index.count(&all).unwrap(), before);
    assert_eq!(find(&index, known), ids(&["$known"]));
    drop(index);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn what_was_read_before_a_room_was_cut_stays_out() {
    let mut index = Index::in_memory().unwrap();
    let cuts = |index: &mut Index| match index.handle(Op::Cuts).unwrap() {
        Reply::Count(n) => n,
        other => panic!("{other:?}"),
    };
    let write = |index: &mut Index, seen: u64, changes: Vec<Change>, joined: Vec<String>| {
        index
            .handle(Op::Apply {
                changes,
                heads: vec![],
                progress: None,
                joined,
                seen,
                choice: None,
            })
            .unwrap();
    };
    let first = cuts(&mut index);
    write(
        &mut index,
        first,
        vec![Change::Message(message("$1", ROOM, ALICE, 1, "kept apart"))],
        vec![],
    );
    // A message decrypted from before the room's deletion, written after
    // it, does not bring its text back; one read after it is taken.
    let before = cuts(&mut index);
    let Reply::Count(cut) = index
        .handle(Op::Forget {
            room_id: ROOM.to_owned(),
        })
        .unwrap()
    else {
        panic!("a forget answers its cut");
    };
    assert_eq!(cut, before + 1);
    write(
        &mut index,
        before,
        vec![Change::Message(message(
            "$2",
            ROOM,
            ALICE,
            2,
            "kept apart again",
        ))],
        vec![],
    );
    assert_eq!(find(&index, filter("kept")), Vec::<String>::new());
    write(
        &mut index,
        cut,
        vec![Change::Message(message("$3", ROOM, ALICE, 3, "kept anew"))],
        vec![],
    );
    assert_eq!(find(&index, filter("kept")), ids(&["$3"]));

    // A room left takes no text until a sync has the account in it again
    // (`a_room_left_and_joined_again_takes_text_in_the_syncs_order`).
    index
        .handle(Op::Leave {
            room_id: ROOM.to_owned(),
            forget: false,
        })
        .unwrap();
    let after = cuts(&mut index);
    write(
        &mut index,
        after,
        vec![Change::Message(message(
            "$5",
            ROOM,
            ALICE,
            5,
            "kept closed",
        ))],
        vec![],
    );
    assert_eq!(text_of(&index, "$5"), None, "the room stayed open");

    // Nothing read before a reset is written after it, but a redaction is
    // taken whenever it was read.
    let mut index = Index::in_memory().unwrap();
    let before = cuts(&mut index);
    index.handle(Op::Reset { keep_picks: false }).unwrap();
    write(
        &mut index,
        before,
        vec![Change::Message(message(
            "$6",
            OTHER,
            ALICE,
            6,
            "kept reset",
        ))],
        vec![],
    );
    assert_eq!(text_of(&index, "$6"), None);
    let after = cuts(&mut index);
    write(
        &mut index,
        after,
        vec![Change::Message(message(
            "$7",
            ROOM,
            ALICE,
            7,
            "kept redacted",
        ))],
        vec![],
    );
    index
        .handle(Op::Forget {
            room_id: ROOM.to_owned(),
        })
        .unwrap();
    write(
        &mut index,
        after,
        vec![Change::Redaction {
            room_id: ROOM.to_owned(),
            event_id: "$8".to_owned(),
        }],
        vec![],
    );
    let last = cuts(&mut index);
    write(
        &mut index,
        last,
        vec![Change::Message(message(
            "$8",
            ROOM,
            ALICE,
            8,
            "kept redacted",
        ))],
        vec![],
    );
    assert_eq!(
        text_of(&index, "$8"),
        None,
        "the redaction read before the cut was lost"
    );
}

#[test]
fn only_a_redaction_that_removes_text_scrubs_the_files() {
    let dir = std::env::temp_dir().join(format!("dirac-index-scrub-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("search.sqlite3");
    let wal = dir.join("search.sqlite3-wal");
    let log = || std::fs::metadata(&wal).map(|m| m.len()).unwrap_or(0);
    let mut index = Index::open(&path, Journal::Wal).unwrap();
    let redaction = |event_id: &str| Change::Redaction {
        room_id: ROOM.to_owned(),
        event_id: event_id.to_owned(),
    };
    apply(
        &mut index,
        vec![Change::Message(message(
            "$1",
            ROOM,
            ALICE,
            1,
            "scrubbed soon",
        ))],
    );
    assert!(log() > 0);
    // Nothing to remove: the log is left as it is.
    apply(&mut index, vec![redaction("$unknown")]);
    assert!(log() > 0, "a redaction of nothing scrubbed the files");
    // Text removed: written out of the log at once.
    apply(&mut index, vec![redaction("$1")]);
    assert_eq!(log(), 0);
    // The same redaction again removes nothing more.
    apply(
        &mut index,
        vec![Change::Message(message("$2", ROOM, ALICE, 2, "kept"))],
    );
    apply(&mut index, vec![redaction("$1")]);
    assert!(log() > 0, "a repeated redaction scrubbed the files");
    drop(index);
    std::fs::remove_dir_all(&dir).unwrap();
}

/// What the sync brought, read under `choice`.
fn live(index: &mut Index, id: &str, text: &str, choice: Choice) {
    index
        .handle(Op::Apply {
            changes: vec![Change::Message(message(id, ROOM, BOB, 1, text))],
            heads: Vec::new(),
            progress: None,
            joined: Vec::new(),
            seen: u64::MAX,
            choice: Some(choice),
        })
        .unwrap();
}

fn choice(index: &mut Index) -> u64 {
    match index.handle(Op::Choice).unwrap() {
        Reply::Count(n) => n,
        other => panic!("{other:?}"),
    }
}

#[test]
fn text_received_while_indexing_was_off_never_goes_in() {
    let mut index = Index::in_memory().unwrap();
    // Before any choice: the first one made counts for what came before.
    let unset = choice(&mut index);
    index.handle(Op::SetDefault(true)).unwrap();
    live(&mut index, "$early", "zqxearly", Choice::Known(unset));
    assert_eq!(find(&index, filter("zqxearly")), ids(&["$early"]));
    // Off, then on again: what came while off, written late, stays out,
    // however it is stamped.
    index.handle(Op::SetEnabled(false)).unwrap();
    let off = choice(&mut index);
    index.handle(Op::SetEnabled(true)).unwrap();
    live(&mut index, "$off", "zqxwhileoff", Choice::Known(off));
    live(&mut index, "$unknown", "zqxwhileoff", Choice::Unknown);
    assert_eq!(find(&index, filter("zqxwhileoff")), Vec::<String>::new());
    // Under the choice in force it goes in; turning on what is on moves
    // nothing.
    let on = choice(&mut index);
    index.handle(Op::SetEnabled(true)).unwrap();
    assert_eq!(choice(&mut index), on);
    live(&mut index, "$on", "zqxwhileon", Choice::Known(on));
    assert_eq!(find(&index, filter("zqxwhileon")), ids(&["$on"]));
}

#[test]
fn what_came_before_the_choice_was_known_counts_only_under_the_one_opened_with() {
    let dir = std::env::temp_dir().join(format!("dirac-index-choice-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("search.sqlite3");
    {
        let mut index = Index::open(&path, Journal::Wal).unwrap();
        index.handle(Op::SetDefault(true)).unwrap();
    }
    let mut index = Index::open(&path, Journal::Wal).unwrap();
    live(&mut index, "$1", "zqxopened", Choice::Unknown);
    assert_eq!(find(&index, filter("zqxopened")), ids(&["$1"]));
    index.handle(Op::SetEnabled(false)).unwrap();
    index.handle(Op::SetEnabled(true)).unwrap();
    live(&mut index, "$2", "zqxlater", Choice::Unknown);
    assert_eq!(find(&index, filter("zqxlater")), Vec::<String>::new());
    drop(index);
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn an_invalidation_applies_once_and_fetches_a_picked_room_again() {
    let mut index = Index::in_memory().unwrap();
    index.pick(ROOM, true).unwrap();
    apply(
        &mut index,
        vec![
            Change::Message(message("$1", ROOM, BOB, 1, "zqxbefore")),
            Change::Redaction {
                room_id: ROOM.to_owned(),
                event_id: "$gone".to_owned(),
            },
            Change::Message(message("$2", OTHER, BOB, 2, "zqxbefore")),
        ],
    );
    let invalidate = |index: &mut Index, source: &str, seq: u64| match index
        .handle(Op::Invalidate {
            room_id: ROOM.to_owned(),
            source: source.to_owned(),
            seq,
        })
        .unwrap()
    {
        Reply::Count(cut) => cut,
        other => panic!("{other:?}"),
    };
    let cut = invalidate(&mut index, "store", 5);
    assert_eq!(find(&index, filter("zqxbefore")), ids(&["$2"]));
    // The pick stays, its history starts over, and what is known redacted
    // stays known.
    assert_eq!(index.picked().unwrap(), ids(&[ROOM]));
    assert!(matches!(
        index.next_job(0).unwrap(),
        Some(Job::Back { token: None, .. })
    ));
    apply(
        &mut index,
        vec![Change::Message(message("$gone", ROOM, BOB, 3, "zqxgone"))],
    );
    assert_eq!(find(&index, filter("zqxgone")), Vec::<String>::new());
    // What was read before it is not written after it.
    index
        .handle(Op::Apply {
            changes: vec![Change::Message(message("$old", ROOM, BOB, 4, "zqxstale"))],
            heads: Vec::new(),
            progress: None,
            joined: Vec::new(),
            seen: cut - 1,
            choice: None,
        })
        .unwrap();
    assert_eq!(find(&index, filter("zqxstale")), Vec::<String>::new());
    // Replayed after a crash, or an older one of the same store, it
    // changes nothing: what came after it stays.
    apply(
        &mut index,
        vec![Change::Message(message("$3", ROOM, BOB, 5, "zqxafter"))],
    );
    // A replay while its deleted text may still be in the files writes it
    // out first.
    index.set_meta(SCRUB_PENDING, "1").unwrap();
    assert_eq!(invalidate(&mut index, "store", 5), cut);
    assert_eq!(index.meta(SCRUB_PENDING).unwrap(), None);
    assert_eq!(invalidate(&mut index, "store", 4), cut);
    assert_eq!(find(&index, filter("zqxafter")), ids(&["$3"]));
    // Another store's counts on their own.
    assert!(invalidate(&mut index, "another", 1) > cut);
    assert_eq!(find(&index, filter("zqxafter")), Vec::<String>::new());
}

#[test]
fn a_forget_is_recorded_until_the_homeserver_confirms_it() {
    let mut index = Index::in_memory().unwrap();
    apply(
        &mut index,
        vec![Change::Message(message("$1", ROOM, BOB, 1, "zqxforgotten"))],
    );
    index
        .handle(Op::Leave {
            room_id: ROOM.to_owned(),
            forget: true,
        })
        .unwrap();
    assert_eq!(find(&index, filter("zqxforgotten")), Vec::<String>::new());
    let forgotten = |index: &mut Index| match index.handle(Op::Forgotten).unwrap() {
        Reply::Rooms(rooms) => rooms,
        other => panic!("{other:?}"),
    };
    assert_eq!(forgotten(&mut index), ids(&[ROOM]));
    index
        .handle(Op::ForgetSent {
            room_id: ROOM.to_owned(),
        })
        .unwrap();
    assert!(forgotten(&mut index).is_empty());
    // Still closed: nothing more is written to it.
    assert!(matches!(
        index.handle(Op::Closed).unwrap(),
        Reply::Rooms(rooms) if rooms == ids(&[ROOM])
    ));
    // A sync that has the account in it again, from another device, does
    // not open it again.
    let before = index.meta_number("cut_seq").unwrap();
    let joined = |index: &mut Index, id: &str, seen: u64| {
        index
            .handle(Op::Apply {
                changes: vec![Change::Message(message(id, ROOM, BOB, 2, "zqxagain"))],
                heads: Vec::new(),
                progress: None,
                joined: ids(&[ROOM]),
                seen,
                choice: None,
            })
            .unwrap();
    };
    joined(&mut index, "$sync", before);
    assert_eq!(find(&index, filter("zqxagain")), Vec::<String>::new());
    assert!(matches!(
        index.handle(Op::Closed).unwrap(),
        Reply::Rooms(rooms) if rooms == ids(&[ROOM])
    ));
    // The account's own join does, under a new cut: what was read before
    // it stays out, what comes after goes in.
    let cut = match index
        .handle(Op::Reopen {
            room_id: ROOM.to_owned(),
        })
        .unwrap()
    {
        Reply::Count(cut) => cut,
        other => panic!("{other:?}"),
    };
    assert!(cut > before);
    assert!(matches!(index.handle(Op::Closed).unwrap(), Reply::Rooms(rooms) if rooms.is_empty()));
    joined(&mut index, "$stale", before);
    assert_eq!(find(&index, filter("zqxagain")), Vec::<String>::new());
    joined(&mut index, "$fresh", cut);
    assert_eq!(find(&index, filter("zqxagain")), ids(&["$fresh"]));
    // A room not closed keeps its cut.
    assert!(matches!(
        index.handle(Op::Reopen { room_id: ROOM.to_owned() }).unwrap(),
        Reply::Count(same) if same == cut
    ));
}

#[test]
fn a_custom_emoji_is_named_from_the_rooms_searched_only() {
    let mut index = Index::in_memory().unwrap();
    let custom = |id: &str, room: &str, target: &str, shortcode: &str| {
        Change::Reaction(Reaction {
            room_id: room.to_owned(),
            shortcode: Some(shortcode.to_owned()),
            ..reaction(id, target, ALICE, 2, "mxc://example.org/zqx")
        })
    };
    apply(
        &mut index,
        vec![
            Change::Message(message("$1", ROOM, BOB, 1, "zqxreacted")),
            custom("$r1", ROOM, "$1", "visible"),
            custom("$r2", OTHER, "$o", "zqxsecretname"),
            custom("$r3", OTHER, "$o", "zqxsecretname"),
        ],
    );
    let hits = index
        .search(&SearchParams {
            filter: SearchFilter {
                rooms: ids(&[ROOM]),
                terms: "zqxreacted".to_owned(),
                ..SearchFilter::default()
            },
            order: SearchOrder::Newest,
            limit: 10,
            cursor: None,
        })
        .unwrap()
        .results;
    assert_eq!(hits[0].reactions[0].shortcode.as_deref(), Some("visible"));
    let aliases = index
        .emoji(
            &EmojiParams {
                rooms: Vec::new(),
                query: "zqxsecret".to_owned(),
                limit: 10,
            },
            &ids(&[ROOM]),
        )
        .unwrap();
    assert!(aliases.is_empty(), "{aliases:?}");
}

/// A message and an edit of it, each encrypted or not, or not known.
fn came(message: Option<bool>, edit: Option<bool>, n: u64) -> (Change, Change) {
    let (said, edited) = (format!("$m{n}"), format!("$e{n}"));
    (
        Change::Message(Message {
            came_encrypted: message,
            ..self::message(&said, ROOM, BOB, n, &format!("zqxfirst{n:04}"))
        }),
        Change::Edit(Edit {
            came_encrypted: edit,
            ..self::edit(&edited, &said, BOB, 100 + n, &format!("zqxedited{n:04}"))
        }),
    )
}

/// An encrypted message is found by its encrypted edits, in whatever order
/// they come; where one of the two is not known to have come encrypted or
/// not, an edit counts as before.
#[test]
fn an_encrypted_message_is_found_by_its_encrypted_edits() {
    let (yes, no) = (Some(true), Some(false));
    let cases = [
        (yes, yes, true),
        (yes, no, false),
        (yes, None, true),
        (no, yes, true),
        (no, no, true),
        (no, None, true),
        (None, yes, true),
        (None, no, true),
        (None, None, true),
    ];
    for edit_first in [false, true] {
        let mut index = Index::in_memory().unwrap();
        for (n, (message, edit, counts)) in (1u64..).zip(cases) {
            let (message, edit) = came(message, edit, n);
            let changes = if edit_first {
                [edit, message]
            } else {
                [message, edit]
            };
            // Days apart, as far as the index can tell.
            for change in changes {
                apply(&mut index, vec![change]);
            }
            let found = |words: String| find(&index, filter(&words)) == ids(&[&format!("$m{n}")]);
            assert_eq!(
                found(format!("zqxedited{n:04}")),
                counts,
                "{n}, {edit_first}"
            );
            assert_eq!(
                found(format!("zqxfirst{n:04}")),
                !counts,
                "{n}, {edit_first}"
            );
        }
        // The edit before one that is deleted is the last that counts.
        let sealed = |id: &str, ts: u64, came: bool, text: &str| {
            Change::Edit(Edit {
                came_encrypted: Some(came),
                ..edit(id, "$m2", BOB, ts, text)
            })
        };
        apply(
            &mut index,
            vec![
                sealed("$older", 200, true, "zqxolder"),
                sealed("$plain", 201, false, "zqxplain"),
                sealed("$newer", 202, true, "zqxnewer"),
            ],
        );
        assert_eq!(find(&index, filter("zqxnewer")), ids(&["$m2"]));
        apply(
            &mut index,
            vec![Change::Redaction {
                room_id: ROOM.to_owned(),
                event_id: "$newer".to_owned(),
            }],
        );
        assert_eq!(find(&index, filter("zqxolder")), ids(&["$m2"]));
        assert_eq!(find(&index, filter("zqxplain")), Vec::<String>::new());
    }
}

/// As the version before this one left an index.
const AS_SCHEMA_8: &str = "ALTER TABLE messages DROP COLUMN came_encrypted; \
     ALTER TABLE edits DROP COLUMN came_encrypted; PRAGMA user_version = 8;";

/// The step from schema 8 keeps every row, and what was indexed before it is
/// edited as before; what comes after goes by whether it came encrypted.
#[test]
fn an_index_of_schema_8_keeps_its_rows_and_their_edits() {
    let dir = std::env::temp_dir().join(format!("dirac-index-eight-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("search.sqlite3");
    const ROWS: u64 = 500;
    {
        let mut index = Index::open(&path, Journal::Wal).unwrap();
        assert!(index.claim("@owner:test DEVICE").unwrap());
        for n in 1..=ROWS {
            let (message, edit) = came(None, None, n);
            // One edited, one whose edit has yet to come, one whose edit
            // came before it.
            let changes = match n % 3 {
                0 => vec![
                    message,
                    edit,
                    Change::Reaction(reaction("$r", "$m3", ALICE, 9, "👍")),
                ],
                1 => vec![message],
                _ => vec![edit],
            };
            apply(&mut index, changes);
        }
        index.conn.execute_batch(AS_SCHEMA_8).unwrap();
    }
    let count = |index: &Index, table: &str| -> i64 {
        index
            .conn
            .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
            .unwrap()
    };
    let mut index = Index::open(&path, Journal::Wal).unwrap();
    let version: i64 = index
        .conn
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(version, 9);
    assert!(index.claim("@owner:test DEVICE").unwrap());
    assert_eq!(
        ["messages", "edits", "reactions"].map(|table| count(&index, table)),
        [333, 333, 1]
    );
    let unknown = |table: &str| {
        index
            .conn
            .query_row(
                &format!("SELECT COUNT(*) FROM {table} WHERE came_encrypted IS NOT NULL"),
                [],
                |r| r.get::<_, i64>(0),
            )
            .unwrap()
            == 0
    };
    assert!(unknown("messages") && unknown("edits"));
    for n in 1..=ROWS {
        let (said, edited) = (format!("zqxfirst{n:04}"), format!("zqxedited{n:04}"));
        let all = ids(&[&format!("$m{n}")]);
        let none = Vec::<String>::new();
        let expected = match n % 3 {
            0 => (none, all),
            1 => (all, none),
            _ => (none.clone(), none),
        };
        assert_eq!(
            (find(&index, filter(&said)), find(&index, filter(&edited))),
            expected,
            "{n}"
        );
    }
    // The other halves come now: known, beside rows that are not.
    for n in [1, 2] {
        let (message, edit) = came(Some(true), Some(false), n);
        apply(&mut index, vec![if n == 1 { edit } else { message }]);
        assert_eq!(
            find(&index, filter(&format!("zqxedited{n:04}"))),
            ids(&[&format!("$m{n}")])
        );
    }
    let (message, edit) = came(Some(true), Some(false), ROWS + 1);
    apply(&mut index, vec![message, edit]);
    assert_eq!(
        find(&index, filter(&format!("zqxfirst{:04}", ROWS + 1))),
        ids(&[&format!("$m{}", ROWS + 1)])
    );
    // Opened again, nothing is left to do.
    drop(index);
    let index = Index::open(&path, Journal::Wal).unwrap();
    assert_eq!(count(&index, "messages"), 335);
    drop(index);
    std::fs::remove_dir_all(&dir).unwrap();
}

/// A search on another connection answers while the step from schema 8 is
/// under way, and after it.
#[test]
fn an_index_of_schema_8_is_searched_while_it_changes() {
    let dir = std::env::temp_dir().join(format!("dirac-index-during-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("search.sqlite3");
    {
        let mut index = Index::open(&path, Journal::Wal).unwrap();
        apply(
            &mut index,
            vec![Change::Message(message("$1", ROOM, BOB, 1, "zqxkept"))],
        );
        index.conn.execute_batch(AS_SCHEMA_8).unwrap();
    }
    let reader = rusqlite::Connection::open(&path).unwrap();
    let matches = || -> i64 {
        reader
            .query_row(
                "SELECT COUNT(*) FROM fts WHERE fts MATCH 'zqxkept'",
                [],
                |r| r.get(0),
            )
            .unwrap()
    };
    reader.execute_batch("BEGIN").unwrap();
    assert_eq!(matches(), 1);
    // The step does not wait for the search that is reading, nor end it.
    let index = Index::open(&path, Journal::Wal).unwrap();
    assert_eq!(matches(), 1);
    reader.execute_batch("COMMIT").unwrap();
    assert_eq!(matches(), 1);
    assert_eq!(find(&index, filter("zqxkept")), ids(&["$1"]));
    drop((index, reader));
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn an_index_of_the_last_schema_keeps_what_it_holds() {
    let dir = std::env::temp_dir().join(format!("dirac-index-seven-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("search.sqlite3");
    {
        let mut index = Index::open(&path, Journal::Wal).unwrap();
        apply(
            &mut index,
            vec![Change::Message(message("$1", ROOM, BOB, 1, "zqxkept"))],
        );
        index.leave(OTHER, false).unwrap();
        // Indexing turned off before the choice was counted.
        index.handle(Op::SetEnabled(false)).unwrap();
        index
            .conn
            .execute_batch(
                "DELETE FROM meta WHERE key = 'choice_epoch'; \
                 DROP TABLE invalidated; CREATE TABLE closed2 (room_id TEXT PRIMARY KEY) WITHOUT ROWID; \
                 INSERT INTO closed2 SELECT room_id FROM closed; DROP TABLE closed; \
                 ALTER TABLE closed2 RENAME TO closed; \
                 ALTER TABLE messages DROP COLUMN came_encrypted; \
                 ALTER TABLE edits DROP COLUMN came_encrypted; PRAGMA user_version = 7;",
            )
            .unwrap();
    }
    let mut index = Index::open(&path, Journal::Wal).unwrap();
    assert_eq!(find(&index, filter("zqxkept")), ids(&["$1"]));
    assert!(matches!(
        index.handle(Op::Closed).unwrap(),
        Reply::Rooms(rooms) if rooms == ids(&[OTHER])
    ));
    assert!(
        matches!(index.handle(Op::Forgotten).unwrap(), Reply::Rooms(rooms) if rooms.is_empty())
    );
    // A choice made before is not the first one: what is received while it
    // holds never goes in once indexing is turned on.
    let off = match index.handle(Op::Choice).unwrap() {
        Reply::Count(choice) => choice,
        other => panic!("{other:?}"),
    };
    index.handle(Op::SetEnabled(true)).unwrap();
    index
        .handle(Op::Apply {
            changes: vec![Change::Message(message(
                "$off",
                ROOM,
                BOB,
                2,
                "zqxwhileoff",
            ))],
            heads: Vec::new(),
            progress: None,
            joined: Vec::new(),
            seen: index.meta_number("cut_seq").unwrap(),
            choice: Some(Choice::Known(off)),
        })
        .unwrap();
    assert_eq!(find(&index, filter("zqxwhileoff")), Vec::<String>::new());
    drop(index);
    std::fs::remove_dir_all(&dir).unwrap();
}

/// A page the homeserver refuses again and again (a token it no longer
/// takes) is not asked for forever: after a few refusals in a row the walk
/// back, or the stretch to fill, starts again from the room's newest event,
/// with everything the index has kept, and fetched again goes in once.
#[test]
fn a_refused_page_starts_its_job_again_from_the_newest_event() {
    let mut index = Index::in_memory().unwrap();
    index.pick(ROOM, true).unwrap();
    let back = |token: &str| Progress::Back {
        room_id: ROOM.to_owned(),
        token: Some(token.to_owned()),
        done: false,
        epoch: 1,
        from: None,
    };
    index
        .apply(
            &[
                Change::Message(message("$9", ROOM, ALICE, 9_000, "zqxnewest")),
                Change::Message(message("$5", ROOM, ALICE, 5_000, "zqxolder")),
                Change::Redaction {
                    room_id: ROOM.to_owned(),
                    event_id: "$7".to_owned(),
                },
            ],
            &[Head {
                room_id: ROOM.to_owned(),
                event_id: "$9".to_owned(),
                ts: 9_000,
            }],
            Some(&back("dead")),
        )
        .unwrap();
    let refused = |index: &mut Index, at: u64, gap: Option<i64>| {
        index
            .handle(Op::JobFailed {
                room_id: ROOM.to_owned(),
                error: "refused".to_owned(),
                retry_at: at,
                refused: true,
                gap,
            })
            .unwrap()
    };
    let back_token = |index: &Index| index_room(index).progress.back_token;
    // Other failures and a report given twice count nothing; a page
    // written in between starts the count again.
    index
        .handle(Op::JobFailed {
            room_id: ROOM.to_owned(),
            error: "timeout".to_owned(),
            retry_at: 10,
            refused: false,
            gap: None,
        })
        .unwrap();
    for at in 11..11 + REFUSALS_BEFORE_RESTART - 1 {
        refused(&mut index, at, None);
        refused(&mut index, at, None);
    }
    assert_eq!(back_token(&index).as_deref(), Some("dead"));
    index.apply(&[], &[], Some(&back("dead"))).unwrap();
    for at in 100..100 + REFUSALS_BEFORE_RESTART - 1 {
        refused(&mut index, at, None);
    }
    assert_eq!(back_token(&index).as_deref(), Some("dead"));
    assert_eq!(index.next_job(50).unwrap(), None, "waits for its retry");
    assert_eq!(
        refused(&mut index, 200, None),
        Reply::Count(1),
        "started again"
    );
    // From the newest event, at once, the room's index as it was.
    assert_eq!(back_token(&index), None);
    assert_eq!(
        index.next_job(0).unwrap(),
        Some(Job::Back {
            room_id: ROOM.to_owned(),
            token: None,
            epoch: 1,
        })
    );
    assert_eq!(index_room(&index).history, HistoryState::Fetching);
    assert_eq!(index_room(&index).messages, 2);
    // Its pages come again: nothing twice, nothing deleted back.
    index
        .apply(
            &[
                Change::Message(message("$9", ROOM, ALICE, 9_000, "zqxnewest")),
                Change::Message(message("$7", ROOM, ALICE, 7_000, "zqxdeleted")),
                Change::Message(message("$5", ROOM, ALICE, 5_000, "zqxolder")),
            ],
            &[],
            Some(&back("t2")),
        )
        .unwrap();
    assert_eq!(index_room(&index).messages, 2);
    assert_eq!(find(&index, filter("zqxnewest")), ids(&["$9"]));
    assert!(find(&index, filter("zqxdeleted")).is_empty());

    // A stretch to fill whose token is refused starts from the newest
    // event, back to the same head.
    index.add_gap(ROOM, Some("gone"), &[]).unwrap();
    let Some(Job::Gap { id, token, .. }) = index.next_job(0).unwrap() else {
        panic!("a stretch to fill");
    };
    assert_eq!(token.as_deref(), Some("gone"));
    for at in 300..300 + REFUSALS_BEFORE_RESTART {
        refused(&mut index, at, Some(id));
    }
    let Some(Job::Gap {
        id: again,
        token,
        stop_event,
        ..
    }) = index.next_job(0).unwrap()
    else {
        panic!("the stretch to fill");
    };
    assert_eq!((again, token, stop_event.as_str()), (id, None, "$9"));
    assert_eq!(
        back_token(&index).as_deref(),
        Some("t2"),
        "the walk back stays"
    );
}

#[test]
fn the_oldest_event_kept_counts_every_kind() {
    let mut index = Index::in_memory().unwrap();
    assert_eq!(index.oldest(ROOM).unwrap(), None);
    apply(
        &mut index,
        vec![
            Change::Message(message("$m", ROOM, ALICE, 5_000, "hi")),
            Change::Message(message("$o", OTHER, ALICE, 1, "other room")),
        ],
    );
    assert_eq!(index.oldest(ROOM).unwrap(), Some(5_000));
    apply(
        &mut index,
        vec![Change::Edit(edit(
            "$e",
            "$absent",
            ALICE,
            4_000,
            "early edit",
        ))],
    );
    assert_eq!(index.oldest(ROOM).unwrap(), Some(4_000));
    apply(
        &mut index,
        vec![Change::Reaction(reaction("$r", "$m", BOB, 3_000, "👍"))],
    );
    assert_eq!(index.oldest(ROOM).unwrap(), Some(3_000));
    apply(
        &mut index,
        vec![Change::Sealed(Sealed {
            event_id: "$s".to_owned(),
            room_id: ROOM.to_owned(),
            session_id: "session".to_owned(),
            ts: 2_000,
            raw: "{}".to_owned(),
        })],
    );
    assert_eq!(
        index
            .handle(Op::Oldest {
                room_id: ROOM.to_owned()
            })
            .unwrap(),
        Reply::Oldest(Some(2_000))
    );
}

/// A walk back whose next page the homeserver refuses goes on from where
/// its last page started, which gives the place after it anew; refused
/// there too, from the room's newest event.
#[test]
fn a_refused_walk_back_goes_on_from_its_last_page_then_the_newest_event() {
    let mut index = Index::in_memory().unwrap();
    index.pick(ROOM, true).unwrap();
    index
        .apply(
            &[Change::Message(message("$5", ROOM, ALICE, 5_000, "kept"))],
            &[],
            Some(&Progress::Back {
                room_id: ROOM.to_owned(),
                token: Some("dead".to_owned()),
                done: false,
                epoch: 1,
                from: Some("alive".to_owned()),
            }),
        )
        .unwrap();
    let refuse = |index: &mut Index, base: u64| {
        for at in base..base + REFUSALS_BEFORE_RESTART {
            index
                .handle(Op::JobFailed {
                    room_id: ROOM.to_owned(),
                    error: "refused".to_owned(),
                    retry_at: at,
                    refused: true,
                    gap: None,
                })
                .unwrap();
        }
    };
    refuse(&mut index, 1);
    assert_eq!(
        index_room(&index).progress.back_token.as_deref(),
        Some("alive")
    );
    refuse(&mut index, 100);
    assert_eq!(index_room(&index).progress.back_token, None);
    assert_eq!(index_room(&index).messages, 1);
}

/// An index opened with a key keeps no word of its messages readable in
/// its files, and opens again only with that key.
#[cfg(feature = "sqlcipher")]
#[test]
fn a_keyed_index_opens_only_with_its_key() {
    let dir = std::env::temp_dir().join(format!("dirac-index-keyed-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("search.sqlite3");
    let key = [7u8; 32];
    {
        let mut index = Index::open_keyed(&path, Journal::Wal, Some(&key)).unwrap();
        apply(
            &mut index,
            vec![Change::Message(message(
                "$1",
                ROOM,
                ALICE,
                1,
                "zebracrossing",
            ))],
        );
    }
    for entry in std::fs::read_dir(&dir).unwrap() {
        let bytes = std::fs::read(entry.unwrap().path()).unwrap();
        assert!(!bytes.windows(13).any(|w| w == b"zebracrossing"));
        assert!(!bytes.windows(13).any(|w| w == b"!a:example.or"));
    }
    let index = Index::open_keyed(&path, Journal::Wal, Some(&key)).unwrap();
    assert_eq!(find(&index, filter("zebracrossing")), ids(&["$1"]));
    drop(index);
    for wrong in [None, Some(&[8u8; 32])] {
        let error = Index::open_keyed(&path, Journal::Wal, wrong)
            .err()
            .expect("refused");
        assert!(error.to_string().contains(crate::UNREADABLE), "{error}");
    }
    std::fs::remove_dir_all(&dir).unwrap();
}

/// SQLite that cannot encrypt refuses a key rather than keep the index in
/// the clear.
#[cfg(not(feature = "sqlcipher"))]
#[test]
fn a_key_is_refused_where_sqlite_cannot_encrypt() {
    let dir = std::env::temp_dir().join(format!("dirac-index-nokey-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("search.sqlite3");
    let error = Index::open_keyed(&path, Journal::Wal, Some(&[7u8; 32]))
        .err()
        .expect("refused");
    assert!(error.to_string().contains("cannot encrypt"), "{error}");
    std::fs::remove_dir_all(&dir).unwrap();
}

/// A room not picked takes in what syncs bring of it; where one skipped part
/// (several messages between two syncs), the stretch is fetched too, back to
/// its head, taking only what came since this device was made.
#[test]
fn a_room_not_picked_fills_what_syncs_skip() {
    let mut index = Index::in_memory().unwrap();
    let gap = |token: &str, brought: &[&str]| Op::AddGap {
        room_id: ROOM.to_owned(),
        token: Some(token.to_owned()),
        brought: brought.iter().map(|id| (*id).to_owned()).collect(),
    };
    let gaps = |index: &Index| -> i64 {
        index
            .conn
            .query_row("SELECT COUNT(*) FROM gaps", [], |r| r.get(0))
            .unwrap()
    };
    // No head yet: read back to when this device was made.
    index.handle(gap("s1", &["$2"])).unwrap();
    let Some(Job::Gap {
        id,
        token,
        stop_event,
        live_only,
        epoch,
        ..
    }) = index.next_job(0).unwrap()
    else {
        panic!("a stretch to fill");
    };
    assert_eq!(
        (token.as_deref(), stop_event.as_str(), live_only),
        (Some("s1"), "", true)
    );
    index
        .apply(
            &[Change::Message(message("$2", ROOM, ALICE, 2, "two"))],
            &[Head {
                room_id: ROOM.to_owned(),
                event_id: "$2".to_owned(),
                ts: 2,
            }],
            Some(&Progress::Gap {
                id,
                token: None,
                done: true,
                epoch,
            }),
        )
        .unwrap();
    assert_eq!(gaps(&index), 0);
    assert_eq!(
        index_room(&index).progress.head_event.as_deref(),
        Some("$2")
    );
    // A sync that brings the head again skipped nothing.
    index.handle(gap("s2", &["$2", "$3"])).unwrap();
    assert_eq!(gaps(&index), 0);
    assert_eq!(index.next_job(0).unwrap(), None);
    // One that does not: the stretch back to the head.
    index.handle(gap("s3", &["$9"])).unwrap();
    let Some(Job::Gap {
        token,
        stop_event,
        live_only,
        ..
    }) = index.next_job(0).unwrap()
    else {
        panic!("a stretch to fill");
    };
    assert_eq!(
        (token.as_deref(), stop_event.as_str(), live_only),
        (Some("s3"), "$2", true)
    );
}

/// An index written before rooms not picked had their gaps fetched is read
/// again for them once: what the syncs skipped before comes in.
#[test]
fn rooms_not_picked_are_read_again_once() {
    let dir = std::env::temp_dir().join(format!("dirac-index-gaps-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("search.sqlite3");
    let gaps = |index: &Index| -> Vec<(String, String)> {
        index
            .conn
            .prepare("SELECT room_id, stop_event FROM gaps ORDER BY room_id")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<std::result::Result<_, _>>()
            .unwrap()
    };
    {
        let mut index = Index::open(&path, Journal::Wal).unwrap();
        index.pick(OTHER, true).unwrap();
        apply(
            &mut index,
            vec![
                Change::Message(message("$1", ROOM, ALICE, 1, "newest only")),
                Change::Message(message("$2", OTHER, ALICE, 1, "picked")),
            ],
        );
        // Nothing to read again in a new index.
        assert_eq!(gaps(&index), Vec::new());
        // As an index of an earlier build left it.
        index
            .conn
            .execute("DELETE FROM meta WHERE key = ?1", [LIVE_GAPS_READ])
            .unwrap();
    }
    {
        let mut index = Index::open(&path, Journal::Wal).unwrap();
        assert_eq!(gaps(&index), vec![(ROOM.to_owned(), String::new())]);
        // The picked room's walk back goes first.
        let back = index.next_job(0).unwrap();
        assert!(matches!(back, Some(Job::Back { .. })), "{back:?}");
        let epoch = index.epoch().unwrap();
        index
            .apply(
                &[],
                &[],
                Some(&Progress::Back {
                    room_id: OTHER.to_owned(),
                    token: None,
                    done: true,
                    epoch,
                    from: None,
                }),
            )
            .unwrap();
        let job = index.next_job(0).unwrap();
        assert!(job.as_ref().is_some_and(Job::is_long), "{job:?}");
        let Some(Job::Gap { id, epoch, .. }) = job else {
            panic!("a stretch to fill");
        };
        index
            .apply(
                &[],
                &[],
                Some(&Progress::Gap {
                    id,
                    token: None,
                    done: true,
                    epoch,
                }),
            )
            .unwrap();
    }
    let index = Index::open(&path, Journal::Wal).unwrap();
    assert_eq!(gaps(&index), Vec::new());
    drop(index);
    std::fs::remove_dir_all(&dir).unwrap();
}

/// A long read of a room not picked (no head to stop at) waits for every
/// other job, and of those the room with the newest message goes first.
#[test]
fn long_reads_come_last_newest_room_first() {
    const THIRD: &str = "!c:example.org";
    let mut index = Index::in_memory().unwrap();
    let job_room = |job: Option<Job>| match job {
        Some(Job::Gap { room_id, .. } | Job::Back { room_id, .. }) => room_id,
        None => panic!("a job"),
    };
    // Two rooms not picked with messages and no head: long reads.
    apply(
        &mut index,
        vec![
            Change::Message(message("$old", OTHER, ALICE, 1_000, "older room")),
            Change::Message(message("$new", THIRD, ALICE, 9_000, "newer room")),
        ],
    );
    for room in [OTHER, THIRD] {
        index
            .handle(Op::AddGap {
                room_id: room.to_owned(),
                token: Some("s1".to_owned()),
                brought: Vec::new(),
            })
            .unwrap();
    }
    // A picked room whose walk back has not begun.
    index.pick(ROOM, true).unwrap();
    let first = index.next_job(0).unwrap();
    assert!(matches!(first, Some(Job::Back { .. })), "{first:?}");
    assert!(!first.as_ref().unwrap().is_long());
    index
        .apply(
            &[],
            &[],
            Some(&Progress::Back {
                room_id: ROOM.to_owned(),
                token: None,
                done: true,
                epoch: index.epoch().unwrap(),
                from: None,
            }),
        )
        .unwrap();
    let next = index.next_job(0).unwrap();
    assert!(next.as_ref().unwrap().is_long());
    assert_eq!(job_room(next), THIRD, "the newest room first");
}

/// Who was active last is the same whether the newest messages tell it or
/// all of them are gone through.
#[test]
fn the_latest_people_are_the_same_read_either_way() {
    let mut index = Index::in_memory().unwrap();
    let room = |n: usize| format!("!r{n}:example.org");
    let user = |n: usize| format!("@u{n:03}:example.org");
    // Several at the same time each; room 9 has only the oldest, room 10 none.
    let changes = (0..NEWEST + 500)
        .map(|n| {
            let at = if n < 300 { 9 } else { n * 7 % 9 };
            let mut said = message(
                &format!("$m{n}"),
                &room(at),
                &user(n * 31 % 170),
                1_000 + n as u64 / 3,
                "hi",
            );
            if n % 4 == 0 {
                said.body.mentioned = vec![user(n * 17 % 90)];
            }
            Change::Message(said)
        })
        .collect();
    apply(&mut index, changes);
    let all: Vec<String> = (0..11).map(room).collect();
    for kind in [SuggestKind::Senders, SuggestKind::Mentioned] {
        for rooms in [&all[..], &all[2..5], &all[3..4], &all[9..10], &all[9..]] {
            for limit in [1, 7, 100, 200] {
                let mut whole = index.people(kind, rooms, None).unwrap();
                whole.truncate(limit);
                let quick = index.people(kind, rooms, Some(limit as u32)).unwrap();
                assert_eq!(quick, whole, "{kind:?} of {} rooms, {limit}", rooms.len());
            }
        }
    }
    let newest = |rooms| {
        let people = index.people_among_newest(SuggestKind::Senders, rooms, 100);
        people.unwrap()
    };
    assert!(newest(&all[..]).is_some(), "a small part tells them");
    assert!(newest(&all[9..]).is_none(), "too few among the newest");
}
