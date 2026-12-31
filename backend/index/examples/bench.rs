//! Fills an index with synthetic messages and times what the app asks of it.
//!
//!     cargo run --release -p dirac-index --features bundled --example bench -- [size]
//!
//! One room holds `size` messages (300,000 by default) and another a tenth
//! of that, over six months from ten senders, fed in pages of 100 as the
//! history of a picked room comes in. One message in a thousand has a rare
//! word, one in a hundred a less common one, every other one a common one.
//! `web/perf/search-index.browser.mjs` does the same in a browser. Output is
//! one JSON object per line.

use std::time::Instant;

use dirac_index::{
    Index, Journal,
    model::{Body, Change, Message, MessageKind, Op, Reply},
};
use dirac_protocol::search::{SearchFilter, SearchOrder, SearchParams};
use serde_json::json;

const PAGE: usize = 100;
const RUNS: usize = 5;

fn message(i: usize, size: usize) -> Change {
    let text = if i.is_multiple_of(1000) {
        "rare common bob"
    } else if i.is_multiple_of(100) {
        "common bob"
    } else if i.is_multiple_of(2) {
        "common ordinary"
    } else {
        "ordinary"
    };
    let room = if i <= size { "!room" } else { "!other" };
    Change::Message(Message {
        came_encrypted: None,
        event_id: format!("${i}"),
        room_id: room.to_owned(),
        sender: format!("@user{}:bench", i % 10),
        ts: 1_700_000_000_000 + i as u64 * 51_840,
        event_type: "m.room.message".to_owned(),
        kind: MessageKind::Message,
        thread_root: None,
        reply_to: None,
        body: Body {
            content: json!({ "msgtype": "m.text", "body": format!("{text} {i:0>180}") }),
            text: text.to_owned(),
            msgtype: Some("m.text".to_owned()),
            mentioned: Vec::new(),
            mentions_me: i.is_multiple_of(500),
            mentions_room: false,
            domains: Vec::new(),
            has_url: false,
        },
    })
}

fn log(value: serde_json::Value) {
    println!("{value}");
}

/// The median time of a few runs of `op`, in milliseconds, and what it found.
fn measure(index: &mut Index, label: &str, op: impl Fn() -> Op) {
    let mut times = Vec::new();
    let mut found = 0;
    for _ in 0..RUNS {
        let start = Instant::now();
        let reply = index.handle(op()).expect(label);
        times.push(start.elapsed().as_secs_f64() * 1000.0);
        found = match reply {
            Reply::Page(page) => page.results.len() as u64,
            Reply::Count(count) => count,
            _ => 0,
        };
    }
    times.sort_by(f64::total_cmp);
    log(json!({ "label": label, "ms": (times[RUNS / 2] * 100.0).round() / 100.0, "found": found }));
}

fn main() {
    let size: usize = std::env::args()
        .nth(1)
        .map(|arg| arg.parse().expect("a number of messages"))
        .unwrap_or(300_000);
    let dir = std::env::temp_dir().join(format!("dirac-index-bench-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("search.sqlite3");
    let mut index = Index::open(&path, Journal::Wal).expect("the index");
    log(json!({ "size": size, "sqlite": rusqlite_version() }));

    let total = size + size / 10;
    let start = Instant::now();
    let mut i = 1;
    while i <= total {
        let changes = (i..(i + PAGE).min(total + 1))
            .map(|i| message(i, size))
            .collect();
        index
            .handle(Op::Apply {
                changes,
                heads: Vec::new(),
                progress: None,
                joined: Vec::new(),
                seen: 0,
                choice: None,
            })
            .expect("a page");
        i += PAGE;
    }
    let fill = start.elapsed().as_secs_f64() * 1000.0;
    index.tidy().expect("tidied");
    let bytes: u64 = std::fs::read_dir(&dir)
        .unwrap()
        .map(|entry| entry.unwrap().metadata().unwrap().len())
        .sum();
    log(
        json!({ "fillMs": fill.round(), "perMessageUs": (fill * 1000.0 / total as f64 * 10.0).round() / 10.0, "bytes": bytes }),
    );

    let filter = |terms: &str| SearchFilter {
        rooms: vec!["!room".to_owned()],
        terms: terms.to_owned(),
        ..Default::default()
    };
    let page = |filter: SearchFilter, order: SearchOrder| {
        Op::Search(SearchParams {
            filter,
            order,
            limit: 20,
            cursor: None,
        })
    };
    for term in ["rare", "common", "absent"] {
        measure(&mut index, &format!("page/{term}"), || {
            page(filter(term), SearchOrder::Newest)
        });
        measure(&mut index, &format!("count/{term}"), || {
            Op::Count(filter(term))
        });
    }
    measure(&mut index, "page/oldest/common", || {
        page(filter("common"), SearchOrder::Oldest)
    });
    measure(&mut index, "page/rank/common", || {
        page(filter("common"), SearchOrder::Rank)
    });
    measure(&mut index, "page/rank/rare", || {
        page(filter("rare"), SearchOrder::Rank)
    });
    measure(&mut index, "page/two-words", || {
        page(filter("rare bob"), SearchOrder::Newest)
    });
    measure(&mut index, "page/sender", || {
        page(
            SearchFilter {
                senders: vec!["@user3:bench".to_owned()],
                ..filter("")
            },
            SearchOrder::Newest,
        )
    });
    measure(&mut index, "page/mentions", || {
        page(
            SearchFilter {
                mentions_me: true,
                ..filter("")
            },
            SearchOrder::Newest,
        )
    });
    measure(&mut index, "count/mentions", || {
        Op::Count(SearchFilter {
            mentions_me: true,
            ..filter("")
        })
    });
    measure(&mut index, "page/both-rooms/rare", || {
        page(
            SearchFilter {
                rooms: vec!["!room".to_owned(), "!other".to_owned()],
                ..filter("rare")
            },
            SearchOrder::Newest,
        )
    });
    // The page after the first, from its cursor.
    let first = match index.handle(page(filter("common"), SearchOrder::Newest)) {
        Ok(Reply::Page(first)) => first,
        other => panic!("a page: {other:?}"),
    };
    measure(&mut index, "page/next/common", || {
        Op::Search(SearchParams {
            filter: filter("common"),
            order: SearchOrder::Newest,
            limit: 20,
            cursor: first.next.clone(),
        })
    });
    // Deletion: a redaction batch that removes text is written out of the
    // files at once (incremental vacuum and a truncating checkpoint); one
    // that removes nothing is not.
    let next = std::cell::Cell::new(1usize);
    let redactions = |count: usize| {
        let first = next.get();
        next.set(first + count * 2);
        Op::Apply {
            changes: (0..count)
                .map(|n| Change::Redaction {
                    room_id: "!room".to_owned(),
                    // The messages up to `size` are in "!room".
                    event_id: format!("${}", first + n * 2),
                })
                .collect(),
            heads: Vec::new(),
            progress: None,
            joined: Vec::new(),
            seen: 0,
            choice: None,
        }
    };
    measure(&mut index, "redact/one", || redactions(1));
    measure(&mut index, "redact/hundred", || redactions(100));
    measure(&mut index, "redact/unknown", || Op::Apply {
        changes: vec![Change::Redaction {
            room_id: "!room".to_owned(),
            event_id: "$unknown".to_owned(),
        }],
        heads: Vec::new(),
        progress: None,
        joined: Vec::new(),
        seen: 0,
        choice: None,
    });
    // Deleting a whole room, once.
    let start = Instant::now();
    index
        .handle(Op::Forget {
            room_id: "!other".to_owned(),
        })
        .expect("a room deleted");
    log(json!({
        "label": "forget/room",
        "ms": (start.elapsed().as_secs_f64() * 100_000.0).round() / 100.0,
    }));
    drop(index);
    std::fs::remove_dir_all(&dir).unwrap();
}

fn rusqlite_version() -> &'static str {
    rusqlite::version()
}
