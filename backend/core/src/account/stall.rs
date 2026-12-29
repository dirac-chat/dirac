//! Watches that the syncs really bring something, and says so when they do
//! not.
//!
//! A sync whose request nobody answers looks, from its state alone, like one
//! that has nothing to bring: it runs. The SDK tells when an answer was due
//! (`SyncService::health`), gives a silent request up then, and asks again
//! over new connections.
//!
//! This decides what the user is told of it ([`Reach`]). A homeserver that
//! answers can be reached, whatever it answers: one that is busy, refuses
//! requests or takes its time is no lost connection, and nothing is said of
//! it until one of the syncs was not answered for [`SHOWN_BUSY_AFTER`]. The
//! account is disconnected only when no connection to the homeserver can be
//! made. Either ends with the first answer that shows it is over.
//!
//! It also asks at once when the device wakes up, or its network changes,
//! goes or comes back, rather than wait for a dead connection to be found
//! out, and keeps a note of each stall for a report of a fault.

use std::time::Duration;

use dirac_protocol::session::{SyncStall, SyncStallDoing, SyncStallFailure, SyncStallSync};
use matrix_sdk::{SyncFailure, SyncHealth, SyncPhase, ruma::time::Instant, sleep::sleep};
use matrix_sdk_ui::sync_service::{State, SyncServiceHealth};
use std::sync::Arc;

use crate::host::{Host, Update};

/// How well the homeserver is reached, by what comes of the syncs.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum Reach {
    /// The syncs bring what there is, as far as anyone can tell.
    #[default]
    Well,
    /// A sync was refused, failed or is overdue, and was not answered since.
    /// Nobody is told; what can wait does.
    Troubled,
    /// The same for [`SHOWN_BUSY_AFTER`], while something answers.
    Busy,
    /// No connection to the homeserver can be made.
    Lost,
}

/// How often the syncs are looked at.
const LOOK_EVERY: Duration = Duration::from_secs(1);

/// How long an answer must have been overdue before it counts.
const SHOWN_AFTER: Duration = Duration::from_secs(3);

/// How long a sync must not have been answered, from the first request that
/// was refused or failed, or from the last answer if none came in time,
/// before the account shows that the homeserver does not answer normally.
/// Each sync by itself: messages do not come although the encryption sync is
/// answered.
const SHOWN_BUSY_AFTER: Duration = Duration::from_secs(60);

/// How long the syncs must have been off before a note is kept of it.
const NOTED_AFTER: Duration = Duration::from_secs(5);

/// How much later than planned a look must come for this device to have been
/// asleep, or the process suspended. A browser delays the timers of a page
/// nobody looks at by up to a minute.
const SLEPT: Duration = Duration::from_secs(if cfg!(target_family = "wasm") { 90 } else { 15 });

/// How far apart two looks must be for the syncs not to have run between
/// them either: the system suspended the process, or the device slept.
const PAUSED_AFTER: Duration = Duration::from_secs(5);

/// How long after that an answer may take to come, over new connections if
/// the old ones died meanwhile, before it is overdue.
const ANSWERED_WITHIN: Duration = Duration::from_secs(8);

/// How long an answer may be overdue, with nothing done about it, before
/// the syncs are stopped and started again. They see to it themselves long
/// before; this is for a fault in that.
const STARTED_AGAIN_AFTER: Duration = Duration::from_secs(300);

/// How much later than it said a sync may act.
const ACTS_WITHIN: Duration = Duration::from_secs(60);

/// How long after a refusal a sync may still wait because of it: the longest
/// a refusal can ask for, and a little more.
const REFUSED_LATELY: Duration = Duration::from_secs(12 * 60);

/// Where the notes of stalls are kept, newest last. Fixed fields from fixed
/// lists only: nothing a homeserver or an error message said.
const STALLS_KEY: &str = "diagnostics/sync-stalls";

/// How many notes are kept, all accounts together.
const STALLS_KEPT: usize = 60;

use crate::util::now_ms;

/// A stall under way.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Going {
    note: SyncStall,
    since: Instant,
    /// Its note is kept.
    kept: bool,
}

/// What the looks at the syncs found, and what follows.
#[derive(Debug, Default)]
struct Watch {
    /// The stall of each sync under way, and the syncs being off.
    rooms: Option<Going>,
    encryption: Option<Going>,
    off: Option<Going>,
    /// When the syncs were last seen off, until one is answered.
    unproven: Option<Instant>,
    /// Since when each sync was not answered although it was to be: the
    /// room list's, the encryption's.
    troubled: [Option<Instant>; 2],
    /// When the syncs were last looked at, and when they last went on after
    /// a time in which nothing here ran. An answer due in that time could
    /// not come: the homeserver was not silent.
    looked: Option<Instant>,
    woke: Option<Instant>,
    /// What the last look said.
    reach: Reach,
    /// Whether the homeserver refuses all requests for now, whichever found
    /// that (`matrix_sdk::homeserver_refusing`). The syncs wait then without
    /// being refused themselves.
    refusing: bool,
}

/// What a look at the syncs calls for.
#[derive(Debug, Default, PartialEq, Eq)]
struct Look {
    reach: Reach,
    /// The notes to keep: of stalls that began, or ended.
    notes: Vec<SyncStall>,
    /// An answer is overdue for so long that the syncs are to be started
    /// again.
    stuck: bool,
}

fn failure(health: &SyncHealth) -> (Option<SyncStallFailure>, Option<u16>) {
    match health.failure {
        None => (None, None),
        Some(SyncFailure::NoAnswer) => (Some(SyncStallFailure::NoAnswer), None),
        Some(SyncFailure::Connection) => (Some(SyncStallFailure::Connection), None),
        Some(SyncFailure::Status(status)) => (Some(SyncStallFailure::Status), Some(status)),
        Some(SyncFailure::Other) => (Some(SyncStallFailure::Other), None),
    }
}

/// Follows one stall: begins it at `since` while there is one, and ends it
/// when there is none anymore. Gives the notes to keep.
fn follow(
    going: &mut Option<Going>,
    stalled: Option<(Instant, SyncStallDoing)>,
    sync: SyncStallSync,
    health: &SyncHealth,
    keep_after: Duration,
    now: Instant,
    notes: &mut Vec<SyncStall>,
) {
    if let Some((since, doing)) = stalled {
        let going = going.get_or_insert_with(|| {
            let ago = now.saturating_duration_since(since);
            Going {
                note: SyncStall {
                    at: now_ms().saturating_sub(ago.as_millis() as u64),
                    lasted: None,
                    sync,
                    doing,
                    failed: 0,
                    failure: None,
                    status: None,
                },
                since,
                kept: false,
            }
        });
        if health.failed > 0 {
            going.note.failed = going.note.failed.max(health.failed);
            (going.note.failure, going.note.status) = failure(health);
        }
        if !going.kept && now.saturating_duration_since(going.since) >= keep_after {
            going.kept = true;
            notes.push(going.note);
        }
    } else if let Some(mut ended) = going.take()
        && ended.kept
    {
        let lasted = now.saturating_duration_since(ended.since);
        ended.note.lasted = Some(lasted.as_millis() as u64);
        notes.push(ended.note);
    }
}

impl Watch {
    /// Takes in how the syncs fare at `now`. `unreachable`: no connection to
    /// the homeserver could be made since it last answered anything
    /// (`HttpClient::unreachable_since`).
    fn look(
        &mut self,
        state: &State,
        health: &SyncServiceHealth,
        unreachable: bool,
        now: Instant,
    ) -> Look {
        let mut look = Look::default();
        let runs = matches!(state, State::Running);
        let off = matches!(state, State::Offline | State::Error(_));
        if !runs && !off {
            // Stopped by the app: whatever was under way is over with.
            *self = Self::default();
            return look;
        }

        let last = self.looked.replace(now).unwrap_or(now);
        if now.saturating_duration_since(last) >= PAUSED_AFTER {
            self.woke = Some(now);
            // Nothing could come meanwhile. What was shown before stays until
            // an answer says otherwise.
            if self.reach != Reach::Busy {
                self.troubled = self.troubled.map(|since| since.map(|_| now));
            }
        }
        let awake = self.woke.map(|woke| woke + ANSWERED_WITHIN);

        if off {
            self.unproven = Some(now);
        } else if self
            .unproven
            .is_some_and(|since| health.room_list.answered.is_some_and(|at| at > since))
        {
            self.unproven = None;
        }

        let overdue = |health: &SyncHealth| {
            let overdue = health.overdue(now).filter(|_| runs)?;
            let doing = match health.phase {
                SyncPhase::Stopped => return None,
                SyncPhase::Waiting => SyncStallDoing::Waiting,
                SyncPhase::Handling => SyncStallDoing::Handling,
            };
            let since = now.checked_sub(overdue)?;
            Some((awake.map_or(since, |awake| since.max(awake)), doing))
        };
        let rooms = overdue(&health.room_list);
        let encryption = overdue(&health.encryption);
        // Not answered before the pause: still so, until an answer says
        // otherwise.
        let before = awake.is_some() && self.reach != Reach::Well;
        let still = [&rooms, &encryption].map(|stalled| before && stalled.is_some());
        let rooms = rooms.filter(|(since, _)| *since <= now);
        let encryption = encryption.filter(|(since, _)| *since <= now);
        let waited = |stalled: &Option<(Instant, SyncStallDoing)>, least: Duration| {
            stalled.as_ref().is_some_and(|(since, doing)| {
                *doing == SyncStallDoing::Waiting && now.saturating_duration_since(*since) >= least
            })
        };
        // One refused goes on asking by itself, as rarely as it was told to.
        let refusing = self.refusing;
        let refused = |health: &SyncHealth| {
            refusing
                || health
                    .refused
                    .is_some_and(|at| now.saturating_duration_since(at) < REFUSED_LATELY)
        };
        // One that waits for an answer long in the making, or before it asks
        // again, does what it is to do: starting it again would only have the
        // homeserver do the same work twice.
        let at_it = |health: &SyncHealth| health.acts_by.is_some_and(|by| now < by + ACTS_WITHIN);
        look.stuck = waited(&rooms, STARTED_AGAIN_AFTER)
            && !refused(&health.room_list)
            && !at_it(&health.room_list)
            || waited(&encryption, STARTED_AGAIN_AFTER)
                && !refused(&health.encryption)
                && !at_it(&health.encryption);
        let overdue = [&rooms, &encryption].map(|stalled| waited(stalled, SHOWN_AFTER));
        let syncs = [&health.room_list, &health.encryption];
        for (index, sync) in syncs.into_iter().enumerate() {
            let since = &mut self.troubled[index];
            let answered = since.is_some_and(|since| sync.answered.is_some_and(|at| at > since));
            let trouble = overdue[index]
                || runs && (sync.failed > 0 || refusing)
                || self.unproven.is_some()
                || still[index];
            if answered || !trouble {
                *since = None;
            }
            if trouble {
                // Nothing came since the last answer, if the next is overdue
                // or was given up.
                let silent = overdue[index] || sync.failure == Some(SyncFailure::NoAnswer);
                let quiet = [sync.answered, self.woke].into_iter().flatten().max();
                since.get_or_insert(quiet.filter(|_| silent).unwrap_or(now));
            }
        }
        look.reach = match self.troubled.into_iter().flatten().min() {
            None => Reach::Well,
            // Off, or on again without an answer yet: a single connection cut
            // on the way is asked for again before that.
            Some(_) if unreachable && (overdue.contains(&true) || self.unproven.is_some()) => {
                Reach::Lost
            }
            Some(since) if now.saturating_duration_since(since) >= SHOWN_BUSY_AFTER => Reach::Busy,
            Some(_) => Reach::Troubled,
        };
        self.reach = look.reach;

        let notes = &mut look.notes;
        follow(
            &mut self.rooms,
            rooms,
            SyncStallSync::Rooms,
            &health.room_list,
            SHOWN_AFTER,
            now,
            notes,
        );
        follow(
            &mut self.encryption,
            encryption,
            SyncStallSync::Encryption,
            &health.encryption,
            SHOWN_AFTER,
            now,
            notes,
        );
        // While the syncs are off, and until one is answered again.
        let since = self.off.map_or(now, |off| off.since);
        let unproven = self.unproven.map(|_| (since, SyncStallDoing::Off));
        let last = if health.room_list.failed >= health.encryption.failed {
            &health.room_list
        } else {
            &health.encryption
        };
        follow(
            &mut self.off,
            unproven,
            SyncStallSync::Both,
            last,
            NOTED_AFTER,
            now,
            notes,
        );
        look
    }
}

/// Notes as stored: the slot (this device's own random ID for the account)
/// with the stall.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
struct StallNote {
    slot: String,
    #[serde(flatten)]
    stall: SyncStall,
}

fn stored_notes(stored: Option<&str>) -> Vec<StallNote> {
    let entries: Vec<serde_json::Value> = stored
        .and_then(|json| serde_json::from_str(json).ok())
        .unwrap_or_default();
    entries
        .into_iter()
        .filter_map(|entry| serde_json::from_value(entry).ok())
        .collect()
}

/// Keeps `stall` for `slot`: in place of its note from when it began, if
/// that is still there.
fn keep_note(mut notes: Vec<StallNote>, slot: &str, stall: SyncStall) -> Vec<StallNote> {
    let same = notes.iter_mut().rev().find(|note| {
        note.slot == slot
            && note.stall.at == stall.at
            && note.stall.sync == stall.sync
            && note.stall.lasted.is_none()
    });
    if let Some(note) = same {
        note.stall = stall;
    } else {
        notes.push(StallNote {
            slot: slot.to_owned(),
            stall,
        });
    }
    let drop = notes.len().saturating_sub(STALLS_KEPT);
    notes.drain(..drop);
    notes
}

async fn note(host: &dyn Host, slot: &str, stall: SyncStall) {
    let slot = slot.to_owned();
    let noted = host
        .update(
            STALLS_KEY,
            Box::new(move |stored: Option<String>| {
                let notes = keep_note(stored_notes(stored.as_deref()), &slot, stall);
                match serde_json::to_string(&notes) {
                    Ok(json) => Update::Set(json),
                    Err(_) => Update::Remove,
                }
            }),
        )
        .await;
    if let Err(error) = noted {
        tracing::debug!(%error, "could not keep the note of a stall");
    }
}

/// The stalls noted for `slot`, oldest first.
pub(crate) async fn noted(host: &dyn Host, slot: &str) -> Vec<SyncStall> {
    let stored = host.load(STALLS_KEY).await.ok().flatten();
    stored_notes(stored.as_deref())
        .into_iter()
        .filter(|note| note.slot == slot)
        .map(|note| note.stall)
        .collect()
}

/// The address this device would send from: another one means another
/// network, where the connections made before are dead. Nothing is sent to
/// find it out, and the addresses asked about exist nowhere.
#[cfg(not(target_family = "wasm"))]
fn own_address() -> Option<std::net::IpAddr> {
    use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr, UdpSocket};
    let from = |own: SocketAddr, to: SocketAddr| {
        let socket = UdpSocket::bind(own).ok()?;
        socket.connect(to).ok()?;
        let address = socket.local_addr().ok()?.ip();
        let in_use = !address.is_unspecified() && !address.is_loopback();
        #[cfg(windows)]
        let in_use = in_use && preferred(address) != Some(false);
        in_use.then_some(address)
    };
    from(
        (Ipv4Addr::UNSPECIFIED, 0).into(),
        (Ipv4Addr::new(192, 0, 2, 1), 9).into(),
    )
    .or_else(|| {
        from(
            (Ipv6Addr::UNSPECIFIED, 0).into(),
            (Ipv6Addr::new(0x2001, 0xdb8, 0, 0, 0, 0, 0, 1), 9).into(),
        )
    })
}

/// Whether Windows prefers `address` as one to send from; `None` if it does
/// not know it. Windows keeps the addresses of an adapter whose network went,
/// with their routes, only no longer preferred: a socket still finds one, so
/// a network that went and came back would look the same all along.
#[cfg(windows)]
fn preferred(address: std::net::IpAddr) -> Option<bool> {
    use std::net::{Ipv4Addr, Ipv6Addr};
    use windows_sys::Win32::{
        NetworkManagement::IpHelper::{
            FreeMibTable, GetUnicastIpAddressTable, MIB_UNICASTIPADDRESS_ROW,
            MIB_UNICASTIPADDRESS_TABLE,
        },
        Networking::WinSock::{AF_INET, AF_INET6, AF_UNSPEC, IpDadStatePreferred},
    };
    let mut table: *mut MIB_UNICASTIPADDRESS_TABLE = std::ptr::null_mut();
    // SAFETY: Windows fills `table`, which is freed below.
    if unsafe { GetUnicastIpAddressTable(AF_UNSPEC, &mut table) } != 0 || table.is_null() {
        return None;
    }
    // SAFETY: the table holds `NumEntries` rows from `Table` on, and each
    // row's address is of the family it names.
    let found = unsafe {
        let first = std::ptr::addr_of!((*table).Table).cast::<MIB_UNICASTIPADDRESS_ROW>();
        std::slice::from_raw_parts(first, (*table).NumEntries as usize)
            .iter()
            .find(|row| {
                let own: Option<std::net::IpAddr> = match row.Address.si_family {
                    AF_INET => Some(
                        Ipv4Addr::from(row.Address.Ipv4.sin_addr.S_un.S_addr.to_ne_bytes()).into(),
                    ),
                    AF_INET6 => Some(Ipv6Addr::from(row.Address.Ipv6.sin6_addr.u.Byte).into()),
                    _ => None,
                };
                own == Some(address)
            })
            .map(|row| row.DadState == IpDadStatePreferred)
    };
    // SAFETY: from `GetUnicastIpAddressTable`, and not read after.
    unsafe { FreeMibTable(table.cast()) };
    found
}

/// A browser tells the page instead, which asks with
/// `session.networkChanged`.
#[cfg(target_family = "wasm")]
fn own_address() -> Option<std::net::IpAddr> {
    None
}

/// Told when an account's watch finds that this device was asleep, or that
/// its network changed or is back, for what else the app then makes up for
/// (the desktop app's look for an update). It keeps one such moment for a
/// listener that comes later, however many accounts told of it.
static CAME_BACK: tokio::sync::Notify = tokio::sync::Notify::const_new();

/// The device woke up, or its network changed or is back. Told only while
/// an account syncs, and to one listener.
pub async fn came_back() {
    CAME_BACK.notified().await;
}

/// A window that can be seen, until it is dropped.
struct InView<'a>(&'a super::Active);

impl<'a> InView<'a> {
    fn new(active: &'a super::Active) -> Self {
        active.in_view.send_modify(|windows| {
            *windows += 1;
            active.client.set_sync_in_view(true);
        });
        Self(active)
    }
}

impl Drop for InView<'_> {
    fn drop(&mut self) {
        self.0.in_view.send_modify(|windows| {
            *windows -= 1;
            self.0.client.set_sync_in_view(*windows > 0);
            if *windows == 0 {
                self.0.first_screen.hidden();
            }
        });
    }
}

impl super::Active {
    /// The syncs know that the app can be seen for as long as a window keeps
    /// this open: how often a homeserver that is away is asked whether it is
    /// back goes by it.
    pub(super) async fn in_view_stream(
        &self,
        emitter: &crate::conn::Emitter,
    ) -> crate::error::Result<()> {
        let _in_view = InView::new(self);
        emitter.snap(&true);
        std::future::pending().await
    }
}

/// Watches the syncs for as long as the account runs, and sets its `reach`.
pub(crate) async fn watch(active: Arc<super::Active>, host: Arc<dyn Host>, slot: String) {
    let (client, sync) = (active.client.clone(), active.sync.clone());
    let reach = active.reach.clone();
    let mut states = sync.state();
    let mut watch = Watch::default();
    let refusing = matrix_sdk::homeserver_refusing(&client.homeserver());
    let mut address = own_address();
    // A device that never had one may only not know it.
    let mut had_address = address.is_some();
    let mut started_again = Instant::now();
    let (mut looked, mut looked_ms) = (Instant::now(), now_ms());
    loop {
        let state = states.get();
        // Someone who comes back to the app learns at once whether the
        // connection still works.
        let in_background = *active.background_now.borrow();
        client.set_sync_attended(!in_background && active.presence.is_in_use());
        let runs = matches!(state, State::Running | State::Offline | State::Error(_));
        let unreachable = client.http_client().unreachable_since().is_some();
        // Made before the look, so that an answer right after it is heard.
        let answer = client.next_sync_response();
        watch.refusing = refusing
            .as_ref()
            .is_some_and(|refusing| !refusing.borrow().is_nothing());
        let look = watch.look(&state, &sync.health(), unreachable, Instant::now());
        reach.set_if_not_eq(look.reach);
        let troubled = look.reach != Reach::Well;
        for stall in look.notes {
            tracing::warn!(?stall, "the sync stalled");
            note(&*host, &slot, stall).await;
        }
        if !runs {
            if states.next().await.is_none() {
                return;
            }
            // Started again, perhaps much later: nothing to make up for.
            address = own_address();
            (looked, looked_ms) = (Instant::now(), now_ms());
            continue;
        }

        if look.stuck && started_again.elapsed() >= STARTED_AGAIN_AFTER {
            tracing::error!("the sync got no answer for minutes; starting it again");
            started_again = Instant::now();
            sync.stop().await;
            sync.start().await;
        }

        tokio::select! {
            next = states.next() => {
                if next.is_none() {
                    return;
                }
            }
            () = sleep(LOOK_EVERY) => {}
            // What was shown is taken back with the first answer.
            () = answer, if troubled => {}
        }

        // By the clock on the wall as well: some systems stop the other one
        // while they sleep.
        let late = looked
            .elapsed()
            .max(Duration::from_millis(now_ms().saturating_sub(looked_ms)));
        let slept = late >= SLEPT;
        // Also when the network went, for the requests to fail at once
        // rather than when their dead connections are found out, and when it
        // came back as it was, for the syncs not to wait any longer.
        let before = std::mem::replace(&mut address, own_address());
        let moved = address != before;
        had_address |= before.is_some();
        (looked, looked_ms) = (Instant::now(), now_ms());
        if slept {
            client.was_away();
        }
        if slept || moved {
            tracing::info!(slept, moved, "leaving the connections to the homeserver");
            if had_address && address.is_none() {
                // The return is the same change, and is told next.
                client.leave_lost_network();
            } else {
                client.renew_sync();
            }
        }
        if slept || moved && address.is_some() {
            CAME_BACK.notify_one();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SECOND: Duration = Duration::from_secs(1);

    fn waiting(due: Instant) -> SyncHealth {
        SyncHealth {
            phase: SyncPhase::Waiting,
            due: Some(due),
            ..Default::default()
        }
    }

    fn both(health: SyncHealth) -> SyncServiceHealth {
        SyncServiceHealth {
            room_list: health,
            encryption: health,
        }
    }

    #[test]
    fn an_answer_that_is_not_due_yet_is_no_silence() {
        let now = Instant::now();
        let mut watch = Watch::default();
        let look = watch.look(
            &State::Running,
            &both(waiting(now + SECOND * 20)),
            false,
            now,
        );
        assert_eq!(look, Look::default());
    }

    #[test]
    fn an_overdue_answer_is_shown_and_noted_until_it_comes() {
        let due = Instant::now();
        let mut watch = Watch::default();
        let mut health = SyncServiceHealth {
            room_list: waiting(due),
            encryption: waiting(due + SECOND * 60),
        };
        // Overdue by a moment, which no one is told about.
        let look = watch.look(&State::Running, &health, false, due + SECOND);
        assert_eq!(look, Look::default());
        health.room_list.failed = 1;
        health.room_list.failure = Some(SyncFailure::NoAnswer);
        let look = watch.look(&State::Running, &health, false, due + SECOND * 4);
        assert_eq!(look.reach, Reach::Troubled);
        let [began] = look.notes[..] else {
            panic!("one note: {:?}", look.notes)
        };
        assert_eq!(began.lasted, None);
        assert_eq!(began.sync, SyncStallSync::Rooms);
        assert_eq!(began.doing, SyncStallDoing::Waiting);
        assert_eq!(began.failure, Some(SyncStallFailure::NoAnswer));
        // Noted once.
        let look = watch.look(&State::Running, &health, false, due + SECOND * 5);
        assert_eq!((look.reach, look.notes.len()), (Reach::Troubled, 0));
        // The answer.
        health.room_list = SyncHealth {
            answered: Some(due + SECOND * 8),
            ..waiting(due + SECOND * 60)
        };
        let look = watch.look(&State::Running, &health, false, due + SECOND * 9);
        assert_eq!(look.reach, Reach::Well);
        assert_eq!(
            look.notes,
            [SyncStall {
                lasted: Some(9_000),
                ..began
            }]
        );
    }

    #[test]
    fn a_sync_started_again_proves_itself_by_an_answer() {
        let start = Instant::now();
        let mut watch = Watch::default();
        let health = both(waiting(start + SECOND * 60));
        let look = watch.look(&State::Offline, &health, false, start);
        assert_eq!(look.reach, Reach::Troubled);
        // It runs, says the SDK.
        let look = watch.look(&State::Running, &health, false, start + SECOND);
        assert_eq!(look.reach, Reach::Troubled);
        // Off and on again for longer than a moment: one outage.
        watch.look(&State::Offline, &health, false, start + SECOND * 4);
        let look = watch.look(&State::Running, &health, false, start + SECOND * 6);
        assert_eq!(look.notes.len(), 1);
        assert_eq!(look.notes[0].doing, SyncStallDoing::Off);
        let mut answered = health;
        answered.room_list.answered = Some(start + SECOND * 7);
        let look = watch.look(&State::Running, &answered, false, start + SECOND * 8);
        assert_eq!(look.reach, Reach::Well);
        assert_eq!(look.notes.len(), 1);
        assert_eq!(look.notes[0].lasted, Some(8_000));
    }

    #[test]
    fn no_answer_for_a_minute_is_told() {
        let start = Instant::now();
        let mut watch = Watch::default();
        // A long poll and its margin.
        let health = both(SyncHealth {
            answered: Some(start),
            ..waiting(start + SECOND * 40)
        });
        for (until, reach) in [(42, Reach::Well), (59, Reach::Troubled), (70, Reach::Busy)] {
            let from = watch.looked.map_or(start, |at| at + SECOND);
            let look = looks(&mut watch, &health, from, start + SECOND * until);
            assert_eq!(look.reach, reach, "after {until} s");
        }
    }

    #[test]
    fn a_request_given_up_counts_from_the_last_answer() {
        let start = Instant::now();
        let mut watch = Watch::default();
        let mut health = both(SyncHealth {
            answered: Some(start),
            ..waiting(start + SECOND * 40)
        });
        looks(&mut watch, &health, start, start + SECOND * 39);
        // The sync gives its request up when the answer was due.
        health.room_list.failed = 1;
        health.room_list.failure = Some(SyncFailure::NoAnswer);
        for (until, reach) in [(59, Reach::Troubled), (61, Reach::Busy)] {
            let from = watch.looked.map_or(start, |at| at + SECOND);
            let look = looks(&mut watch, &health, from, start + SECOND * until);
            assert_eq!(look.reach, reach, "after {until} s");
        }
    }

    #[test]
    fn one_sync_answered_does_not_hide_that_the_other_is_not() {
        let start = Instant::now();
        let mut watch = Watch::default();
        let refused = SyncHealth {
            failed: 1,
            failure: Some(SyncFailure::Status(503)),
            ..waiting(start + SECOND)
        };
        for second in 0..70 {
            let now = start + SECOND * second;
            let answered = SyncHealth {
                answered: Some(now),
                ..waiting(now + SECOND * 30)
            };
            // The encryption sync is answered all along, the messages do not
            // come.
            let health = SyncServiceHealth {
                room_list: refused,
                encryption: answered,
            };
            let expected = if second < 60 {
                Reach::Troubled
            } else {
                Reach::Busy
            };
            let look = watch.look(&State::Running, &health, false, now);
            assert_eq!(look.reach, expected, "after {second} s");
        }
        let now = start + SECOND * 71;
        let answered = both(SyncHealth {
            answered: Some(now),
            ..waiting(now + SECOND * 30)
        });
        let look = watch.look(&State::Running, &answered, false, now);
        assert_eq!(look.reach, Reach::Well);
    }

    #[test]
    fn syncs_that_wait_as_the_homeserver_refuses_others_are_told_after_a_minute() {
        let start = Instant::now();
        let mut watch = Watch::default();
        // Answered before, and not sent since.
        let health = both(SyncHealth {
            answered: Some(start),
            phase: SyncPhase::Waiting,
            ..Default::default()
        });
        let look = looks(&mut watch, &health, start + SECOND, start + SECOND * 9);
        assert_eq!(look.reach, Reach::Well);
        watch.refusing = true;
        for (until, reach) in [(68, Reach::Troubled), (71, Reach::Busy)] {
            let from = watch.looked.expect("looked") + SECOND;
            let look = looks(&mut watch, &health, from, start + SECOND * until);
            assert_eq!((look.reach, look.stuck), (reach, false), "after {until} s");
        }
        // It takes requests again.
        watch.refusing = false;
        let look = watch.look(&State::Running, &health, false, start + SECOND * 72);
        assert_eq!(look.reach, Reach::Well);
    }

    /// Looks at `health` every second from `from` to `to`.
    fn looks(watch: &mut Watch, health: &SyncServiceHealth, from: Instant, to: Instant) -> Look {
        let mut now = from;
        loop {
            let look = watch.look(&State::Running, health, false, now);
            if now >= to {
                return look;
            }
            now += SECOND;
        }
    }

    #[test]
    fn the_time_the_process_was_suspended_is_no_silence() {
        let start = Instant::now();
        let mut watch = Watch::default();
        let health = both(waiting(start + SECOND * 15));
        looks(&mut watch, &health, start, start + SECOND * 5);
        // Suspended with a request under way, for hours.
        let woke = start + SECOND * 20_000;
        let look = watch.look(&State::Running, &health, false, woke);
        assert_eq!(look, Look::default());
        // Asked again, which takes a moment.
        let look = looks(&mut watch, &health, woke, woke + SECOND * 10);
        assert_eq!(look, Look::default());
        // No answer comes: the homeserver cannot be reached.
        let look = watch.look(&State::Running, &health, false, woke + SECOND * 11);
        assert_eq!((look.reach, look.stuck), (Reach::Troubled, false));
        let look = looks(
            &mut watch,
            &health,
            woke + SECOND * 12,
            woke + ANSWERED_WITHIN + STARTED_AGAIN_AFTER,
        );
        assert!(look.stuck);
    }

    #[test]
    fn disconnected_before_the_process_was_suspended_is_so_until_an_answer_comes() {
        let due = Instant::now();
        let mut watch = Watch::default();
        let mut health = both(waiting(due));
        let look = looks(&mut watch, &health, due, due + SECOND * 4);
        assert_eq!(look.reach, Reach::Troubled);
        let woke = due + SECOND * 20_000;
        let look = looks(&mut watch, &health, woke, woke + SECOND * 10);
        // Not found out anew: whoever shows it may wait a moment.
        assert_eq!(look.reach, Reach::Troubled);
        health = both(SyncHealth {
            answered: Some(woke + SECOND * 10),
            ..waiting(woke + SECOND * 60)
        });
        let look = watch.look(&State::Running, &health, false, woke + SECOND * 11);
        assert_eq!(look.reach, Reach::Well);
    }

    #[test]
    fn handling_an_answer_for_long_is_noted_and_not_called_disconnected() {
        let due = Instant::now();
        let mut watch = Watch::default();
        let health = both(SyncHealth {
            phase: SyncPhase::Handling,
            ..waiting(due)
        });
        let look = watch.look(&State::Running, &health, false, due + SECOND * 5);
        assert_eq!(look.reach, Reach::Well);
        assert_eq!(look.notes.len(), 2);
        assert_eq!(look.notes[0].doing, SyncStallDoing::Handling);
    }

    #[test]
    fn a_sync_the_app_stopped_is_not_silent() {
        let due = Instant::now();
        let mut watch = Watch::default();
        let health = both(waiting(due));
        let look = watch.look(&State::Running, &health, false, due + SECOND * 9);
        assert_eq!(look.reach, Reach::Troubled);
        let look = watch.look(&State::Idle, &health, false, due + SECOND * 10);
        assert_eq!(look, Look::default());
    }

    #[test]
    fn notes_are_kept_in_place_and_the_oldest_go() {
        let stall = |at| SyncStall {
            at,
            lasted: None,
            sync: SyncStallSync::Rooms,
            doing: SyncStallDoing::Waiting,
            failed: 0,
            failure: None,
            status: None,
        };
        let mut notes = Vec::new();
        for at in 0..STALLS_KEPT as u64 + 5 {
            notes = keep_note(notes, "abc", stall(at));
        }
        assert_eq!(notes.len(), STALLS_KEPT);
        assert_eq!(notes[0].stall.at, 5);
        let last = STALLS_KEPT as u64 + 4;
        notes = keep_note(
            notes,
            "abc",
            SyncStall {
                lasted: Some(7),
                ..stall(last)
            },
        );
        assert_eq!(notes.len(), STALLS_KEPT);
        assert_eq!(notes.last().unwrap().stall.lasted, Some(7));
        let json = serde_json::to_string(&notes).unwrap();
        assert_eq!(stored_notes(Some(&json)), notes);
        assert!(stored_notes(Some("not json")).is_empty());
    }

    /// The syncs know that the app can be seen for as long as any window of
    /// it can, and at once.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_syncs_know_whether_a_window_can_be_seen() {
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(|_| None).await;
        let (sender, _received) = tokio::sync::mpsc::unbounded_channel();
        let conn = crate::conn::Connection::new(Arc::new(move |message| {
            let _ = sender.send(message);
        }));
        let window = |id: u32| {
            let subscribe =
                dirac_protocol::Subscribe::parse("inView", serde_json::json!({})).unwrap();
            account.subscribe(&conn, id, subscribe, None);
        };
        let becomes = async |in_view: bool| {
            for _ in 0..100 {
                if active.client.sync_in_view() == in_view {
                    return true;
                }
                sleep(Duration::from_millis(10)).await;
            }
            false
        };
        assert!(!active.client.sync_in_view());
        window(1);
        assert!(becomes(true).await, "one window");
        window(2);
        while *active.in_view.borrow() < 2 {
            sleep(Duration::from_millis(10)).await;
        }
        conn.remove_sub(1);
        while *active.in_view.borrow() > 1 {
            sleep(Duration::from_millis(10)).await;
        }
        assert!(active.client.sync_in_view(), "the other is still seen");
        conn.remove_sub(2);
        assert!(becomes(false).await, "none is seen");
        drop(active);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn windows_tells_whether_an_address_is_in_use() {
        assert_eq!(preferred(std::net::Ipv4Addr::LOCALHOST.into()), Some(true));
        assert_eq!(preferred(std::net::Ipv6Addr::LOCALHOST.into()), Some(true));
        assert_eq!(
            preferred(std::net::Ipv4Addr::new(192, 0, 2, 1).into()),
            None
        );
        if let Some(address) = own_address() {
            assert_eq!(preferred(address), Some(true));
        }
    }
}
