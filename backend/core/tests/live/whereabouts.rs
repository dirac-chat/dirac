//! Someone who uses Dirac is never offline for it: what the account's own
//! Dirac shows of it, what others see of it through a homeserver that
//! forgets it, answers slowly, limits or keeps no presence, and what is
//! shown of someone whose messages arrive.

use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst},
    },
    time::{Duration, Instant},
};

use super::{
    Backend, CleanUp, CreateRoomParams, Empty, OtherClient, Proxy, Ui, Verdict, json, json_of,
    live, login, names_itself, p, presence_of, start, support, tokio,
};

/// The accounts only these tests use, two to a test, so that what others
/// see of them is theirs alone.
const WHEREABOUTS_ACCOUNTS: std::ops::Range<usize> = 47..51;

/// Held by each test that uses the first pair of them, or the second.
static PAIRS: [tokio::sync::Mutex<()>; 2] = [
    tokio::sync::Mutex::const_new(()),
    tokio::sync::Mutex::const_new(()),
];

/// Two accounts in a room: one runs Dirac behind a proxy, the other is a
/// client that only looks, and tells nothing of itself.
struct Pair {
    // In the order they end: the sessions go before the accounts are
    // cleaned up.
    ui: Ui,
    backend: Backend,
    proxy: Proxy,
    me: String,
    room_id: String,
    other: OtherClient,
    account: support::TestAccount,
    homeserver: String,
    clean: CleanUp,
    _turn: tokio::sync::MutexGuard<'static, ()>,
}

impl Pair {
    async fn new(
        pair: usize,
        name: &str,
        rule: impl Fn(&support::Seen<'_>) -> Verdict + Send + Sync + 'static,
    ) -> Option<Self> {
        let Some((homeserver, accounts)) = live() else {
            eprintln!("skipped: no test homeserver configured");
            return None;
        };
        assert!(
            accounts.len() >= WHEREABOUTS_ACCOUNTS.end,
            "these tests need fifty-one accounts"
        );
        let turn = PAIRS[pair].lock().await;
        let account = accounts[WHEREABOUTS_ACCOUNTS.start + pair * 2].clone();
        let other = &accounts[WHEREABOUTS_ACCOUNTS.start + pair * 2 + 1];
        let mut clean = CleanUp::new(&homeserver, &[&account, other]);
        let backend = start(&clean.dir(name)).await;
        let mut ui = Ui::connect(&backend);
        let proxy = Proxy::start(&homeserver, rule).await;
        let me = login(&mut ui, &proxy.url, &account).await;
        let other = OtherClient::login(&homeserver, other).await;
        let room_id = ui
            .request::<p::RoomCreate>(
                Some(&me),
                CreateRoomParams {
                    request: json!({ "is_direct": true, "invite": [other.user_id.as_str()] }),
                },
            )
            .await
            .room_id;
        other.join(&room_id).await;
        let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
        ui.wait(rooms, "the room", |r| r.keyed.get(&room_id).map(|_| ()))
            .await;
        Some(Self {
            ui,
            backend,
            proxy,
            me,
            room_id,
            other,
            account,
            homeserver,
            clean,
            _turn: turn,
        })
    }

    /// What the other client reads of the account.
    async fn seen(&self) -> String {
        state_of(&self.other, &self.me).await
    }

    /// Waits until the other client reads the account `wanted`.
    async fn until_seen(&self, wanted: &str, within: u64, what: &str) -> Duration {
        let began = Instant::now();
        loop {
            let seen = self.seen().await;
            if seen == wanted {
                return began.elapsed();
            }
            assert!(
                began.elapsed() < Duration::from_secs(within),
                "{what}: still {seen} after {within} s; {:?}",
                self.told()
            );
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
    }

    /// Everything the other client reads of the account, once a second.
    async fn watch(&self, seconds: u64) -> Vec<String> {
        let mut seen = Vec::new();
        for _ in 0..seconds {
            seen.push(self.seen().await);
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
        seen
    }

    /// What Dirac asked and told of presence.
    fn told(&self) -> Vec<String> {
        self.proxy
            .lines("")
            .into_iter()
            .map(|(_, line)| line)
            .filter(|line| {
                line.contains("presence")
                    || line.contains("/read_markers")
                    || line.contains("server_version")
            })
            .collect()
    }

    /// The open member list of the room, with both members' rows in view.
    async fn list(&mut self) -> u32 {
        let users = vec![self.me.clone(), self.other.user_id.clone()];
        self.ui
            .subscribe::<p::PresenceStream>(
                Some(&self.me),
                p::presence::PresenceParams {
                    room_id: Some(self.room_id.clone()),
                    users,
                },
            )
            .await
    }

    fn shown(&self, list: u32, user: &str) -> Option<String> {
        presence_of(self.ui.replica(list), user)
    }
}

async fn state_of(client: &OtherClient, user: &str) -> String {
    let answer = client.presence(user).await;
    answer["presence"].as_str().unwrap_or("none").to_owned()
}

fn is_own_read(seen: &support::Seen<'_>, user: &str) -> bool {
    seen.method == "GET"
        && seen.path.contains("/presence/")
        && seen
            .path
            .contains(user.split(':').next().unwrap().trim_start_matches('@'))
}

/// Writes a message as the other client.
async fn write(client: &OtherClient, room_id: &str, text: &str) {
    let txn = format!("{:?}", Instant::now()).replace(|c: char| !c.is_ascii_digit(), "");
    let answer = json_of(
        client
            .http
            .put(format!(
                "{}/_matrix/client/v3/rooms/{}/send/m.room.message/{txn}",
                client.homeserver,
                room_id.replace('!', "%21").replace(':', "%3A")
            ))
            .bearer_auth(&client.token)
            .header("Content-Type", "application/json")
            .body(json!({ "msgtype": "m.text", "body": text }).to_string())
            .send()
            .await
            .expect("a message"),
    )
    .await;
    assert!(answer["event_id"].is_string(), "{answer}");
}

/// The homeserver takes the beats and does nothing with them for longer
/// than it keeps a device (Synapse started again, or a computer that slept
/// through them): once it takes them again, the account in use is online
/// again within a beat or two, not at the next read minutes later.
#[tokio::test(flavor = "multi_thread")]
async fn an_account_in_use_is_back_online_soon_after_the_homeserver_let_it_go() {
    let swallow = Arc::new(AtomicBool::new(false));
    let swallowing = swallow.clone();
    let Some(mut pair) = Pair::new(0, "whereabouts-lapse", move |seen| {
        let beat = seen.path.ends_with("/read_markers")
            || seen.path.ends_with("/v3/sync") && seen.query.contains("set_presence=online");
        if swallowing.load(SeqCst) && beat {
            Verdict::Answer(200, json!({ "next_batch": "nothing" }))
        } else {
            Verdict::Forward
        }
    })
    .await
    else {
        return;
    };
    pair.ui.window_in_use(&pair.me.clone()).await;
    pair.until_seen("online", 60, "in use").await;
    // Settled: the first minute reads more often.
    tokio::time::sleep(Duration::from_secs(35)).await;
    swallow.store(true, SeqCst);
    tokio::time::sleep(Duration::from_secs(45)).await;
    let during = pair.seen().await;
    swallow.store(false, SeqCst);
    let took = pair
        .until_seen("online", 65, "after the homeserver let the account go")
        .await;
    eprintln!("MEASURE {during} while the beats did nothing; online {took:?} after");
    let after = pair.watch(40).await;
    assert!(after.iter().all(|s| s == "online"), "{after:?}");
    pair.backend.shutdown().await;
}

/// A homeserver whose answers about presence take more than a second, and
/// that takes no more changes of presence once the account is online (429 to
/// each, as for an account whose other devices make them): the account in
/// use stays online all the same.
#[tokio::test(flavor = "multi_thread")]
async fn a_slow_homeserver_that_limits_changes_still_has_the_account_online() {
    let limited = Arc::new(AtomicBool::new(false));
    let limits = limited.clone();
    let Some(mut pair) = Pair::new(1, "whereabouts-slow", move |seen| {
        let put = seen.method == "PUT";
        if !seen.path.contains("/presence/") || put && !limits.load(SeqCst) {
            Verdict::Forward
        } else if put {
            Verdict::Answer(
                429,
                json!({ "errcode": "M_LIMIT_EXCEEDED", "error": "Slow down", "retry_after_ms": 4000 }),
            )
        } else {
            Verdict::Hold(Duration::from_millis(1500))
        }
    })
    .await
    else {
        return;
    };
    pair.ui.window_in_use(&pair.me.clone()).await;
    pair.until_seen("online", 60, "in use on a slow homeserver")
        .await;
    limited.store(true, SeqCst);
    let after = pair.watch(100).await;
    assert!(after.iter().all(|s| s == "online"), "{after:?}");
    pair.backend.shutdown().await;
}

/// Nothing about anybody's presence can be read for longer than a homeserver
/// keeps a device it does not hear from, first because it fails and then
/// because it is limited: the account in use stays online all along. Nobody
/// writes, so nothing but the homeserver's word tells the other.
#[tokio::test(flavor = "multi_thread")]
async fn reads_that_fail_or_are_limited_take_nobody_offline() {
    let mode = Arc::new(AtomicUsize::new(0));
    let now = mode.clone();
    let Some(mut pair) = Pair::new(0, "whereabouts-reads", move |seen| {
        if seen.method != "GET" || !seen.path.contains("/presence/") {
            return Verdict::Forward;
        }
        match now.load(SeqCst) {
            0 => Verdict::Forward,
            1 => Verdict::Answer(503, json!({ "errcode": "M_UNKNOWN", "error": "Down" })),
            _ => Verdict::Answer(
                429,
                json!({ "errcode": "M_LIMIT_EXCEEDED", "error": "Slow down", "retry_after_ms": 100_000 }),
            ),
        }
    })
    .await
    else {
        return;
    };
    pair.ui.window_in_use(&pair.me.clone()).await;
    pair.list().await;
    pair.until_seen("online", 60, "in use").await;
    // Settled: the first minute reads more often.
    tokio::time::sleep(Duration::from_secs(35)).await;
    for (what, number) in [("failing", 1), ("limited", 2)] {
        mode.store(number, SeqCst);
        let seen = pair.watch(100).await;
        mode.store(0, SeqCst);
        assert!(
            seen.iter().all(|s| s == "online"),
            "{what}: {seen:?} {:?}",
            pair.told()
        );
        tokio::time::sleep(Duration::from_secs(30)).await;
    }
    pair.backend.shutdown().await;
}

/// Whether changes of presence hold an account on this homeserver
/// (Synapse).
pub(super) async fn takes_changes(homeserver: &str) -> bool {
    !super::is_tuwunel(homeserver).await
        && !matrix_sdk::reqwest::get(format!("{homeserver}/_continuwuity/server_version"))
            .await
            .is_ok_and(|a| a.status().is_success())
}

/// Another device of the account, idle, has just made the one change of
/// presence Synapse takes in ten seconds. The user comes back to this one:
/// online at once.
#[tokio::test(flavor = "multi_thread")]
async fn coming_back_does_not_wait_for_another_device_s_change() {
    let Some(mut pair) = Pair::new(1, "whereabouts-back", |_| Verdict::Forward).await else {
        return;
    };
    if !takes_changes(&pair.homeserver).await {
        eprintln!("skipped: the homeserver limits no changes");
        return;
    }
    let elsewhere = OtherClient::login(&pair.homeserver, &pair.account).await;
    pair.until_seen("unavailable", 90, "nobody at it").await;
    // Dirac's own change is taken a few seconds before.
    let changes = || pair.proxy.count("PUT /_matrix/client/v3/presence/");
    let made = changes();
    while changes() == made {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    elsewhere
        .set_presence(json!({ "presence": "unavailable" }))
        .await;
    pair.ui.window_in_use(&pair.me.clone()).await;
    let took = pair.until_seen("online", 4, "back in use").await;
    eprintln!("MEASURE online {took:?} after coming back");
    pair.backend.shutdown().await;
}

/// The homeserver limits the reads of presence while Dirac runs with nobody
/// at it, and the user sets a status in another client meanwhile: it stays.
#[tokio::test(flavor = "multi_thread")]
async fn a_status_is_never_put_back_while_reads_are_limited() {
    let limit = Arc::new(AtomicBool::new(false));
    let limits = limit.clone();
    let Some(pair) = Pair::new(0, "whereabouts-status", move |seen| {
        if seen.method == "GET" && seen.path.contains("/presence/") && limits.load(SeqCst) {
            Verdict::Answer(
                429,
                json!({ "errcode": "M_LIMIT_EXCEEDED", "error": "Slow down", "retry_after_ms": 60_000 }),
            )
        } else {
            Verdict::Forward
        }
    })
    .await
    else {
        return;
    };
    if !takes_changes(&pair.homeserver).await {
        eprintln!("skipped: the homeserver takes no changes");
        return;
    }
    let elsewhere = OtherClient::login(&pair.homeserver, &pair.account).await;
    let status = async || pair.other.presence(&pair.me).await["status_msg"].clone();
    pair.until_seen("unavailable", 90, "nobody at it").await;
    elsewhere
        .set_presence(json!({ "presence": "unavailable", "status_msg": "Before" }))
        .await;
    // Dirac has read it.
    tokio::time::sleep(Duration::from_secs(35)).await;
    assert_eq!(status().await, "Before");
    limit.store(true, SeqCst);
    tokio::time::sleep(Duration::from_secs(30)).await;
    elsewhere
        .set_presence(json!({ "presence": "unavailable", "status_msg": "After" }))
        .await;
    for _ in 0..50 {
        assert_eq!(status().await, "After", "{:?}", pair.told());
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
    limit.store(false, SeqCst);
    pair.until_seen("unavailable", 90, "read again").await;
    assert_eq!(status().await, "After", "{:?}", pair.told());
    pair.backend.shutdown().await;
}

/// The homeserver does not find the account's own presence, or fails every
/// change of it: it is asked ever less often, not again and again.
#[tokio::test(flavor = "multi_thread")]
async fn own_presence_that_fails_is_asked_about_less_often() {
    let mode = Arc::new(AtomicUsize::new(0));
    let now = mode.clone();
    let Some(pair) = Pair::new(1, "whereabouts-failing", move |seen| {
        if !seen.path.contains("/presence/") {
            return Verdict::Forward;
        }
        match (now.load(SeqCst), seen.method) {
            (1, "GET") => Verdict::Answer(
                404,
                json!({ "errcode": "M_NOT_FOUND", "error": "Presence not found" }),
            ),
            (2, "PUT") => {
                Verdict::Answer(500, json!({ "errcode": "M_UNKNOWN", "error": "Try again" }))
            }
            _ => Verdict::Forward,
        }
    })
    .await
    else {
        return;
    };
    if !takes_changes(&pair.homeserver).await {
        eprintln!("skipped: the homeserver takes no changes");
        return;
    }
    pair.until_seen("unavailable", 90, "nobody at it").await;
    let all = || pair.proxy.count("/_matrix/client/v3/presence/");
    for (what, number) in [("not found", 1), ("failing changes", 2)] {
        tokio::time::sleep(Duration::from_secs(5)).await;
        let before = all();
        mode.store(number, SeqCst);
        tokio::time::sleep(Duration::from_secs(75)).await;
        let asked = all() - before;
        mode.store(0, SeqCst);
        eprintln!("MEASURE {what}: {asked} requests in 75 s");
        // After 5, 10 and 20 seconds, then a beat apart; a read each, and a
        // change after it where the read is answered.
        assert!(asked <= 5 * number, "{what}: {asked}: {:?}", pair.told());
        pair.until_seen("unavailable", 60, "taken again").await;
    }
    pair.backend.shutdown().await;
}

/// Two Diracs of one account, one in use and then the other: the first turns
/// idle, which shows the account idle to nobody while the second is in use.
#[tokio::test(flavor = "multi_thread")]
async fn turning_idle_leaves_the_account_online_for_another_in_use() {
    let Some(mut pair) = Pair::new(1, "whereabouts-turns", |_| Verdict::Forward).await else {
        return;
    };
    let dir = pair.clean.dir("whereabouts-turns-second");
    let second = support::start_idle_after(&dir, Duration::from_secs(30)).await;
    let mut second_ui = Ui::connect(&second);
    let me = login(&mut second_ui, &pair.homeserver, &pair.account).await;
    second_ui.window_in_use(&me).await;
    pair.until_seen("online", 60, "in use in the second").await;
    // The first is in use from here on, long past the other's half minute.
    pair.ui.window_in_use(&me).await;
    tokio::time::sleep(Duration::from_secs(5)).await;
    let seen = pair.watch(60).await;
    assert!(seen.iter().all(|s| s == "online"), "{seen:?}");
    drop(second_ui);
    second.shutdown().await;
    pair.backend.shutdown().await;
}

/// Two Diracs of one account: one runs with nobody at it (the desktop app in
/// the tray), the other is in use. The account is online, whatever the idle
/// one says, and never offline when the one in use goes.
#[tokio::test(flavor = "multi_thread")]
async fn an_idle_dirac_never_outweighs_the_one_in_use() {
    let Some(mut pair) = Pair::new(0, "whereabouts-two", |_| Verdict::Forward).await else {
        return;
    };
    // The first is left alone: idle.
    // Tuwunel and Continuwuity keep the account as the test before left it
    // for minutes, and Dirac leaves an account online that it did not put
    // there.
    let tuwunel_or_continuwuity = super::is_tuwunel(&pair.homeserver).await
        || matrix_sdk::reqwest::get(format!("{}/_continuwuity/server_version", pair.homeserver))
            .await
            .is_ok_and(|a| a.status().is_success());
    let within = if tuwunel_or_continuwuity { 700 } else { 90 };
    pair.until_seen("unavailable", within, "nobody at the first")
        .await;
    let dir = pair.clean.dir("whereabouts-two-second");
    let second = start(&dir).await;
    let mut second_ui = Ui::connect(&second);
    let me = login(&mut second_ui, &pair.homeserver, &pair.account).await;
    assert_eq!(me, pair.me);
    second_ui.window_in_use(&me).await;
    let took = pair.until_seen("online", 45, "in use in the second").await;
    eprintln!("MEASURE online {took:?} after the second Dirac was in use");
    let both = pair.watch(75).await;
    assert!(both.iter().all(|s| s == "online"), "{both:?}");
    // The first shows its own account as the homeserver has it: there.
    let list = pair.list().await;
    let shown = pair.shown(list, &pair.me.clone());
    assert_ne!(shown.as_deref(), Some("offline"));
    // The one in use quits: idle by the first, never offline.
    drop(second_ui);
    second.shutdown().await;
    drop(second);
    let after = pair.watch(60).await;
    assert!(after.iter().all(|s| s != "offline"), "{after:?}");
    pair.backend.shutdown().await;
}

/// A browser cannot read what the homeserver answers about its name, and
/// another client of the account is online when Dirac starts, so what the
/// homeserver does is all there is to go by. The other client goes, and the
/// account in use in Dirac stays online.
#[tokio::test(flavor = "multi_thread")]
async fn the_account_stays_online_when_another_client_of_it_goes() {
    let Some(mut pair) = Pair::new(1, "whereabouts-unnamed", |seen| {
        if names_itself(seen) {
            Verdict::Answer(502, json!({ "error": "Bad gateway" }))
        } else {
            Verdict::Forward
        }
    })
    .await
    else {
        return;
    };
    let elsewhere = OtherClient::login(&pair.homeserver, &pair.account).await;
    elsewhere
        .set_presence(json!({ "presence": "online" }))
        .await;
    pair.ui.window_in_use(&pair.me.clone()).await;
    for _ in 0..4 {
        tokio::time::sleep(Duration::from_secs(12)).await;
        elsewhere
            .set_presence(json!({ "presence": "online" }))
            .await;
    }
    drop(elsewhere);
    let after = pair.watch(90).await;
    assert!(
        after.iter().all(|s| s == "online"),
        "{after:?}; {:?}",
        pair.told()
    );
    pair.backend.shutdown().await;
}

/// A homeserver that keeps no presence, and answers like Synapse with it
/// off: nobody is offline on that evidence. The account's own row shows it
/// as this Dirac has it; someone who writes is there.
#[tokio::test(flavor = "multi_thread")]
async fn without_presence_nobody_is_offline() {
    let Some(mut pair) = Pair::new(0, "whereabouts-none", |seen| {
        if names_itself(seen) {
            Verdict::Answer(
                404,
                json!({ "errcode": "M_UNRECOGNIZED", "error": "Not found" }),
            )
        } else if !seen.path.contains("/presence/") {
            Verdict::Forward
        } else if seen.method == "PUT" {
            Verdict::Answer(200, json!({}))
        } else {
            Verdict::Answer(200, json!({ "presence": "offline" }))
        }
    })
    .await
    else {
        return;
    };
    let (me, other) = (pair.me.clone(), pair.other.user_id.clone());
    let window = pair.ui.window_in_use(&me).await;
    let list = pair.list().await;
    pair.ui
        .wait(list, "the own row", |r| {
            (presence_of(r, &me).as_deref() == Some("online")).then_some(())
        })
        .await;
    pair.ui
        .wait(window, "presence found off", |r| {
            (r.value["disabled"] == true).then_some(())
        })
        .await;
    for _ in 0..10 {
        pair.ui.pump(Duration::from_secs(1)).await;
        assert_eq!(pair.shown(list, &me).as_deref(), Some("online"));
        assert!(
            pair.shown(list, &other).is_none_or(|s| s == "unknown"),
            "{:?}",
            pair.shown(list, &other)
        );
    }
    write(&pair.other, &pair.room_id, "Here I am").await;
    let wrote = Instant::now();
    while pair.shown(list, &other).as_deref() != Some("online") {
        assert!(
            wrote.elapsed() < Duration::from_secs(60),
            "someone who writes is {:?}: {:?}",
            pair.shown(list, &other),
            pair.proxy.lines("")
        );
        pair.ui.pump(Duration::from_millis(250)).await;
    }
    pair.backend.shutdown().await;
}

/// The homeserver says "offline" of the account itself, and once, right
/// after it was told, as a busy one that has not caught up does: the own row
/// shows what this Dirac knows, and presence does not count as off.
#[tokio::test(flavor = "multi_thread")]
async fn the_own_row_is_what_this_dirac_knows() {
    let reads = Arc::new(AtomicUsize::new(0));
    let (count, behind) = (reads.clone(), Arc::new(AtomicBool::new(true)));
    let lagging = behind.clone();
    let name = live().map(|(_, accounts)| accounts[WHEREABOUTS_ACCOUNTS.start + 2].user.clone());
    let Some(mut pair) = Pair::new(1, "whereabouts-own", move |seen| {
        if lagging.load(SeqCst) && name.as_ref().is_some_and(|name| is_own_read(seen, name)) {
            count.fetch_add(1, SeqCst);
            Verdict::Edit(Box::new(|_, _| (200, json!({ "presence": "offline" }))))
        } else {
            Verdict::Forward
        }
    })
    .await
    else {
        return;
    };
    let (me, other) = (pair.me.clone(), pair.other.user_id.clone());
    let window = pair.ui.window_in_use(&me).await;
    let list = pair.list().await;
    let began = Instant::now();
    while began.elapsed() < Duration::from_secs(25) {
        pair.ui.pump(Duration::from_millis(500)).await;
        let own = pair.shown(list, &me);
        assert!(
            own.as_deref() == Some("online") || (own.is_none() && began.elapsed().as_secs() < 5),
            "the own row {own:?} after {:?}",
            began.elapsed()
        );
        if reads.load(SeqCst) >= 3 {
            behind.store(false, SeqCst);
        }
    }
    assert!(reads.load(SeqCst) > 0, "{:?}", pair.told());
    assert_ne!(pair.ui.replica(window).value["disabled"], true);
    // Someone nobody ever heard of presence of, before and after a word.
    let before = pair.shown(list, &other);
    assert_ne!(before.as_deref(), Some("offline"), "on no evidence");
    write(&pair.other, &pair.room_id, "Good morning").await;
    let wrote = Instant::now();
    pair.ui
        .wait(list, "someone who writes", |r| {
            (presence_of(r, &other).as_deref() == Some("online")).then_some(())
        })
        .await;
    eprintln!("MEASURE there {:?} after their message", wrote.elapsed());
    pair.backend.shutdown().await;
}

/// Synapse records what someone does who it took for gone, and goes on
/// answering `offline`: last active a moment ago, again and again. They are
/// there.
#[tokio::test(flavor = "multi_thread")]
async fn someone_active_after_they_went_offline_is_there() {
    let now = Arc::new(AtomicBool::new(false));
    let active = now.clone();
    let since = Instant::now();
    let name = live().map(|(_, accounts)| accounts[WHEREABOUTS_ACCOUNTS.start + 1].user.clone());
    let Some(mut pair) = Pair::new(0, "whereabouts-active", move |seen| {
        if names_itself(seen) {
            Verdict::Answer(
                404,
                json!({ "errcode": "M_UNRECOGNIZED", "error": "Not found" }),
            )
        } else if name.as_ref().is_some_and(|name| is_own_read(seen, name)) {
            let ago = if active.load(SeqCst) {
                1000
            } else {
                600_000 + since.elapsed().as_millis() as u64
            };
            Verdict::Answer(
                200,
                json!({ "presence": "offline", "last_active_ago": ago }),
            )
        } else {
            Verdict::Forward
        }
    })
    .await
    else {
        return;
    };
    let (me, other) = (pair.me.clone(), pair.other.user_id.clone());
    pair.ui.window_in_use(&me).await;
    let list = pair.list().await;
    let user = pair
        .ui
        .subscribe::<p::PresenceStream>(
            Some(&me),
            p::presence::PresenceParams {
                room_id: None,
                users: vec![other.clone()],
            },
        )
        .await;
    pair.ui
        .wait(user, "someone gone", |r| {
            (presence_of(r, &other).as_deref() == Some("offline")).then_some(())
        })
        .await;
    now.store(true, SeqCst);
    pair.ui
        .wait(user, "someone the homeserver sees active", |r| {
            (presence_of(r, &other).as_deref() == Some("online")).then_some(())
        })
        .await;
    pair.ui
        .wait(list, "the same in the member list", |r| {
            (presence_of(r, &other).as_deref() == Some("online")).then_some(())
        })
        .await;
    pair.backend.shutdown().await;
}
