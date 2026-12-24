//! Which entries of a pool go when the pool is over its budget: the rule
//! that keeps the newest pictures of every room, so that one busy room
//! cannot empty the cache of all the others.
//!
//! Half of the budget is shared out between rooms by water-filling: each
//! room may keep its newest entries up to a common level of bytes (times its
//! weight), and what a quiet room does not use goes to the others. The other
//! half keeps whatever is newest anywhere. Entries read in the last minutes
//! are never evicted. Everything counts bytes, never entries, so a large
//! entry takes exactly its size from its room's share.

use std::collections::HashMap;

/// How long an entry that was read stays protected: what is on screen, or
/// was just opened, is not taken away under the user.
pub const PROTECTED_MS: u64 = 10 * 60 * 1000;

/// The share of a pool's budget the fair floor shares out between rooms.
const FLOOR_SHARE: f64 = 0.5;

/// A pool cleaned because it went over its budget is cleaned down to this
/// share of it, so that the next few writes do not clean it again.
pub const CLEAN_TO: f64 = 0.95;

/// No entry larger than this share of its pool's budget is admitted: one
/// item can never push out more than a sixteenth of a pool.
pub const ADMIT_DIVISOR: u64 = 16;

/// Whether an entry of `bytes` may enter a pool of `budget`.
pub fn admits(bytes: u64, budget: u64) -> bool {
    bytes <= budget / ADMIT_DIVISOR
}

/// One entry of a pool, as the rule sees it.
#[derive(Clone, Debug)]
pub struct Item<R> {
    pub id: i64,
    /// What the entry belongs to for the fair share: an account's room.
    pub room: R,
    /// When its event was sent (milliseconds): newer is kept first.
    pub event_ts: u64,
    pub bytes: u64,
    /// When it was last read (milliseconds), if ever.
    pub last_access: Option<u64>,
    /// A room's weight in the fair share: 2 for favorites and direct chats,
    /// else 1. Every entry of a room carries the same.
    pub weight: u32,
}

/// The ids of the entries to evict so that the pool keeps within `budget`
/// bytes, at `now` (milliseconds).
pub fn evict<R: Eq + std::hash::Hash + Clone>(
    items: &[Item<R>],
    budget: u64,
    now: u64,
) -> Vec<i64> {
    let total: u64 = items.iter().map(|i| i.bytes).sum();
    if total <= budget {
        return Vec::new();
    }
    let mut keep = vec![false; items.len()];
    let mut used = 0u64;
    // Nothing was sent later than now, whatever it says.
    let sent = |n: usize| items[n].event_ts.min(now);

    // 1. Protected: read in the last minutes.
    for (n, item) in items.iter().enumerate() {
        if item
            .last_access
            .is_some_and(|at| now.saturating_sub(at) < PROTECTED_MS)
        {
            keep[n] = true;
            used += item.bytes;
        }
    }

    // 2. Each entry's cumulative size in its room, newest first, divided by
    // the room's weight.
    let mut rooms: HashMap<&R, Vec<usize>> = HashMap::new();
    for (n, item) in items.iter().enumerate() {
        rooms.entry(&item.room).or_default().push(n);
    }
    let mut cumulative = vec![0f64; items.len()];
    for list in rooms.values_mut() {
        list.sort_by(|a, b| (sent(*b).cmp(&sent(*a))).then(items[*b].id.cmp(&items[*a].id)));
        let mut sum = 0u64;
        for &n in list.iter() {
            sum += items[n].bytes;
            cumulative[n] = sum as f64 / f64::from(items[n].weight.max(1));
        }
    }

    // 3. The fair floor: the highest level whose entries fit in its share.
    let floor = (budget as f64 * FLOOR_SHARE) as u64;
    let mut by_level: Vec<usize> = (0..items.len()).collect();
    by_level.sort_by(|a, b| cumulative[*a].total_cmp(&cumulative[*b]));
    let mut level_sum = 0u64;
    let mut at = 0;
    while at < by_level.len() {
        // Entries of one level are taken together or not at all.
        let level = cumulative[by_level[at]];
        let mut end = at;
        let mut group = 0u64;
        while end < by_level.len() && cumulative[by_level[end]] == level {
            group += items[by_level[end]].bytes;
            end += 1;
        }
        if level_sum + group > floor {
            break;
        }
        level_sum += group;
        for &n in &by_level[at..end] {
            if !keep[n] {
                keep[n] = true;
                used += items[n].bytes;
            }
        }
        at = end;
    }

    // 4. Recency for the rest, newest first anywhere, until the first that
    // does not fit.
    let mut rest: Vec<usize> = (0..items.len()).filter(|n| !keep[*n]).collect();
    rest.sort_by(|a, b| (sent(*b).cmp(&sent(*a))).then(items[*b].id.cmp(&items[*a].id)));
    for n in rest {
        if used + items[n].bytes > budget {
            break;
        }
        keep[n] = true;
        used += items[n].bytes;
    }

    items
        .iter()
        .zip(keep)
        .filter(|(_, kept)| !kept)
        .map(|(item, _)| item.id)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const MB: u64 = 1024 * 1024;
    const GB: u64 = 1024 * MB;
    const DAY: u64 = 86_400_000;

    /// The worked example of the design (`evict-sim.py`): one busy room
    /// posting 500 pictures of 1.5 MB a day, forty quiet rooms posting 3 of
    /// 2 MB a week, for `days`.
    fn worked_example(days: u64) -> Vec<Item<String>> {
        let mut items = Vec::new();
        let mut id = 0;
        let mut push = |room: String, ts: u64, bytes: u64| {
            id += 1;
            items.push(Item {
                id,
                room,
                event_ts: ts,
                bytes,
                last_access: None,
                weight: 1,
            });
        };
        for d in 0..days {
            for k in 0..500 {
                push("A".into(), d * DAY + k * 172_800, 3 * MB / 2);
            }
        }
        for r in 0..40u64 {
            for k in 0..days * 3 / 7 {
                push(format!("Q{r}"), k * (7 * DAY / 3) + r * 997_000, 2 * MB);
            }
        }
        items
    }

    struct Kept {
        count: usize,
        oldest_days_back: f64,
    }

    fn kept(items: &[Item<String>], evicted: &[i64], room: &str, now: u64) -> Kept {
        let evicted: std::collections::HashSet<_> = evicted.iter().collect();
        let left: Vec<_> = items
            .iter()
            .filter(|i| i.room == room && !evicted.contains(&i.id))
            .collect();
        Kept {
            count: left.len(),
            oldest_days_back: left
                .iter()
                .map(|i| (now - i.event_ts) as f64 / DAY as f64)
                .fold(0.0, f64::max),
        }
    }

    fn within_one_percent(actual: usize, expected: usize) {
        let off = (actual as f64 - expected as f64).abs() / expected as f64;
        assert!(off <= 0.01, "{actual} is not within 1% of {expected}");
    }

    #[test]
    fn the_worked_example_keeps_every_quiet_room_and_days_of_the_busy_one() {
        let budget = 9 * GB / 2;
        for (days, busy, quiet) in [(60, 1738, 25), (365, 1578, 28)] {
            let items = worked_example(days);
            let now = days * DAY;
            let evicted = evict(&items, budget, now);
            let gone: std::collections::HashSet<i64> = evicted.iter().copied().collect();
            let a = kept(&items, &evicted, "A", now);
            within_one_percent(a.count, busy);
            for r in 0..40 {
                let q = kept(&items, &evicted, &format!("Q{r}"), now);
                within_one_percent(q.count, quiet);
            }
            let left: u64 = items
                .iter()
                .filter(|i| !gone.contains(&i.id))
                .map(|i| i.bytes)
                .sum();
            assert!(left <= budget);
            // A quiet room reaches back about two months, the busy one days.
            let q0 = kept(&items, &evicted, "Q0", now);
            assert!(q0.oldest_days_back > 55.0, "{}", q0.oldest_days_back);
            assert!(a.oldest_days_back < 4.0, "{}", a.oldest_days_back);
        }
    }

    /// What says it is from the future counts as just sent: once something
    /// newer is there, it goes like anything else.
    #[test]
    fn nothing_is_newer_than_now() {
        let item = |id: i64, event_ts: u64| Item {
            id,
            room: "A",
            event_ts,
            bytes: MB,
            last_access: None,
            weight: 1,
        };
        let now = 1_000_000;
        let items = [item(1, u64::MAX), item(2, now), item(3, now)];
        assert_eq!(evict(&items, 2 * MB, now), [1]);
    }

    #[test]
    fn plain_recency_would_have_emptied_the_quiet_rooms() {
        // The comparison of the design: with no floor (all of the budget by
        // recency), a year of the example leaves each quiet room two pictures.
        let items = worked_example(365);
        let now = 365 * DAY;
        let budget = 9 * GB / 2;
        let mut order: Vec<_> = items.iter().collect();
        order.sort_by_key(|item| std::cmp::Reverse(item.event_ts));
        let mut used = 0;
        let mut q0 = 0;
        for item in order {
            if used + item.bytes > budget {
                break;
            }
            used += item.bytes;
            q0 += usize::from(item.room == "Q0");
        }
        assert!(q0 <= 3, "{q0}");
        let fair = kept(&items, &evict(&items, budget, now), "Q0", now);
        assert!(fair.count >= 27);
    }

    #[test]
    fn a_room_of_large_files_keeps_to_its_share() {
        // The example after 60 days, and beside it a room posting a file of
        // 90 MB every hour (admitted: under a sixteenth of 4.5 GB).
        let budget = 9 * GB / 2;
        let days = 60;
        let now = days * DAY;
        let mut items = worked_example(days);
        for (id, h) in (1_000_001..).zip(0..days * 24) {
            items.push(Item {
                id,
                room: "L".into(),
                event_ts: h * DAY / 24 + 1_000,
                bytes: 90 * MB,
                last_access: None,
                weight: 1,
            });
        }
        assert!(admits(90 * MB, budget));
        let evicted = evict(&items, budget, now);
        for r in 0..40 {
            let q = kept(&items, &evicted, &format!("Q{r}"), now);
            assert_eq!(q.count, 25, "quiet room Q{r}");
        }
        let large = kept(&items, &evicted, "L", now);
        let busy = kept(&items, &evicted, "A", now);
        // The large room and the busy room share what the quiet rooms leave,
        // the large one keeping its newest files only.
        assert!(large.count * 90 > 0 && large.oldest_days_back < 1.0);
        assert!(busy.count > 300, "{}", busy.count);
        let gone: std::collections::HashSet<i64> = evicted.iter().copied().collect();
        let kept_bytes: u64 = items
            .iter()
            .filter(|i| !gone.contains(&i.id))
            .map(|i| i.bytes)
            .sum();
        assert!(kept_bytes <= budget);
    }

    #[test]
    fn an_item_larger_than_a_sixteenth_of_its_pool_is_not_admitted() {
        assert!(admits(100 * MB, 1600 * MB));
        assert!(!admits(100 * MB + 1, 1600 * MB));
        assert!(!admits(1, 0));
    }

    #[test]
    fn a_room_whose_newest_item_alone_is_over_its_share_still_gets_the_recency_half() {
        let items = vec![
            Item {
                id: 1,
                room: "a",
                event_ts: 10,
                bytes: 70,
                last_access: None,
                weight: 1,
            },
            Item {
                id: 2,
                room: "b",
                event_ts: 5,
                bytes: 10,
                last_access: None,
                weight: 1,
            },
            Item {
                id: 3,
                room: "b",
                event_ts: 1,
                bytes: 10,
                last_access: None,
                weight: 1,
            },
            Item {
                id: 4,
                room: "a",
                event_ts: 2,
                bytes: 70,
                last_access: None,
                weight: 1,
            },
        ];
        // Budget 100: floor 50 holds room b (20) but not a's 70; recency then
        // keeps a's newest (70 + 20 = 90) and not its older one.
        assert_eq!(evict(&items, 100, DAY), vec![4]);
    }

    #[test]
    fn weights_double_a_rooms_share() {
        let mut items = Vec::new();
        for (n, room) in ["fav", "plain"].iter().enumerate() {
            for k in 0..10u64 {
                items.push(Item {
                    id: (n as i64) * 100 + k as i64,
                    room: *room,
                    event_ts: k,
                    bytes: 10,
                    last_access: None,
                    weight: if *room == "fav" { 2 } else { 1 },
                });
            }
        }
        // Budget 60 and nothing newer elsewhere: floor 30 is water-filled at
        // level 10: fav keeps 2 entries (20/2), plain 1. The recency half then
        // takes the newest anywhere.
        let evicted = evict(&items, 60, DAY);
        let fav_kept = 10 - evicted.iter().filter(|id| **id < 100).count();
        let plain_kept = 10 - evicted.iter().filter(|id| **id >= 100).count();
        assert_eq!(fav_kept + plain_kept, 6);
        assert!(fav_kept >= plain_kept);
    }

    #[test]
    fn what_was_read_in_the_last_minutes_stays() {
        let now = 100 * DAY;
        let mut items: Vec<Item<&str>> = (0..10)
            .map(|k| Item {
                id: k,
                room: "r",
                event_ts: k as u64,
                bytes: 10,
                last_access: None,
                weight: 1,
            })
            .collect();
        items[0].last_access = Some(now - PROTECTED_MS / 2);
        items[1].last_access = Some(now - PROTECTED_MS - 1);
        let evicted = evict(&items, 50, now);
        assert!(!evicted.contains(&0), "read a moment ago");
        assert!(evicted.contains(&1), "read long ago, and old");
        assert_eq!(evicted.len(), 5);
    }

    #[test]
    fn an_empty_or_small_pool_loses_nothing() {
        assert!(evict::<&str>(&[], 0, 0).is_empty());
        let items = vec![Item {
            id: 1,
            room: "r",
            event_ts: 1,
            bytes: 10,
            last_access: None,
            weight: 1,
        }];
        assert!(evict(&items, 10, 0).is_empty());
        // Lowering the budget below everything evicts everything not read.
        assert_eq!(evict(&items, 0, 0), vec![1]);
    }
}
