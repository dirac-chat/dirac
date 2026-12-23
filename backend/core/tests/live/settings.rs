//! The settings an account keeps: they follow it to all of its devices, and
//! what two devices write over each other comes back.

use std::sync::atomic::{AtomicBool, Ordering::SeqCst};

use dirac_core::protocol::settings::{SetSettingsParams, SettingChange};

use super::tokio;
use super::*;

/// The account this test signs in as, which no other test uses (README).
const SETTINGS_ACCOUNT: usize = 87;

const PREFERENCES: &str = "chat.dirac.preferences";

/// One device of the account, behind a proxy that counts its requests.
struct Device {
    ui: Ui,
    account: String,
    settings: u32,
    proxy: Proxy,
    /// Its connections drop.
    away: Arc<AtomicBool>,
    _backend: Backend,
    dir: std::path::PathBuf,
}

impl Device {
    async fn new(name: &str, homeserver: &str, account: &TestAccount) -> Self {
        let away = Arc::new(AtomicBool::new(false));
        let gone = away.clone();
        let proxy = Proxy::start(homeserver, move |_| match gone.load(SeqCst) {
            true => Verdict::Drop,
            false => Verdict::Forward,
        })
        .await;
        let dir = data_dir(name);
        let backend = start(&dir).await;
        let mut ui = Ui::connect(&backend);
        let account = login(&mut ui, &proxy.url, account).await;
        let settings = ui
            .subscribe::<p::SettingsStream>(Some(&account), Empty {})
            .await;
        ui.wait(settings, "what the account has", |settings| {
            (settings.value["you"]["kept"] != "unknown").then_some(())
        })
        .await;
        Self {
            ui,
            account,
            settings,
            proxy,
            away,
            _backend: backend,
            dir,
        }
    }

    async fn set(&mut self, changes: &[(&str, Value)]) {
        let changes = changes
            .iter()
            .map(|(key, value)| SettingChange {
                key: (*key).to_owned(),
                value: value.clone(),
                age: 0,
            })
            .collect();
        let account = self.account.clone();
        self.ui
            .request::<p::SettingsSet>(Some(&account), SetSettingsParams { changes })
            .await;
    }

    /// Waits until this device goes by these, and nothing waits.
    async fn has(&mut self, wanted: &[(&str, Value)]) {
        let what = format!("{wanted:?} on {}", self.dir.display());
        self.ui
            .wait(self.settings, &what, |settings| {
                let you = &settings.value["you"];
                let there = wanted
                    .iter()
                    .all(|(key, value)| you["values"][*key] == *value);
                (there && you["waiting"] == false).then_some(())
            })
            .await;
    }

    /// Waits until this device has both servers for Explore Rooms, and says
    /// all of them in their order.
    async fn servers(&mut self, two: [&str; 2]) -> Value {
        self.ui
            .wait(self.settings, &format!("{two:?}"), |settings| {
                let servers = settings.value["exploreServers"].clone();
                let there = |name| servers.as_array().unwrap().contains(&json!(name));
                two.into_iter().all(there).then_some(servers)
            })
            .await
    }

    /// Writes the event as something else than Dirac would.
    async fn write_raw(&mut self, content: Value) {
        let account = self.account.clone();
        self.ui
            .request::<p::AccountSetData>(
                Some(&account),
                SetAccountDataParams {
                    room_id: None,
                    event_type: PREFERENCES.to_owned(),
                    content,
                },
            )
            .await;
    }

    fn writes(&self) -> usize {
        self.proxy
            .count_all(&["PUT ", &format!("/account_data/{PREFERENCES}")])
    }
}

fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
}

#[tokio::test(flavor = "multi_thread")]
async fn settings_follow_the_account_to_every_device() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let me = accounts
        .get(SETTINGS_ACCOUNT)
        .expect("this test needs the eighty-eighth account");
    let mut a = Device::new("settings-a", &homeserver, me).await;
    let mut b = Device::new("settings-b", &homeserver, me).await;
    // An earlier run may have left something.
    let earlier = a.ui.replica(a.settings).value["you"]["values"]["theme"].clone();
    let (first, second) = match earlier == "dark" {
        true => ("light", "dark"),
        false => ("dark", "light"),
    };

    // Two changes are one write, and the other device has them.
    let clock = json!(first == "dark");
    a.set(&[("theme", json!(first))]).await;
    a.set(&[("clock24", clock.clone())]).await;
    a.has(&[("theme", json!(first)), ("clock24", clock.clone())])
        .await;
    assert_eq!(a.writes(), 1);
    b.has(&[("theme", json!(first)), ("clock24", clock.clone())])
        .await;
    assert_eq!(b.writes(), 0);

    // A device without a connection keeps its change, and the later one of
    // the same setting stands.
    b.away.store(true, SeqCst);
    b.set(&[
        ("theme", json!("system")),
        ("dateFormat", json!("DD/MM/YYYY")),
    ])
    .await;
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    a.set(&[("theme", json!(second)), ("messageSpacing", json!("200"))])
        .await;
    a.has(&[("theme", json!(second))]).await;
    b.away.store(false, SeqCst);
    let all = [
        ("theme", json!(second)),
        ("dateFormat", json!("DD/MM/YYYY")),
        ("messageSpacing", json!("200")),
        ("clock24", clock.clone()),
    ];
    a.has(&all).await;
    b.has(&all).await;

    // Both write in the same moment: whichever the homeserver keeps, both
    // changes are there in the end.
    let before = a.writes() + b.writes();
    let (developer, markdown) = (json!(first == "dark"), json!(first != "dark"));
    futures_util::join!(
        async {
            let one = ("exploreServer:one.example", json!(true));
            a.set(&[("developerTools", developer.clone()), one]).await
        },
        async {
            let two = ("exploreServer:two.example", json!(true));
            b.set(&[("markdown", markdown.clone()), two]).await
        }
    );
    let both = [("developerTools", developer), ("markdown", markdown)];
    a.has(&both).await;
    b.has(&both).await;
    let writes = a.writes() + b.writes() - before;
    assert!(writes <= 4, "{writes} writes for two changes");
    let servers = ["one.example", "two.example"];
    assert_eq!(a.servers(servers).await, b.servers(servers).await);

    // Entries from clocks that are wrong: a month ahead is changed all the
    // same, and a time nothing can have yet counts for nothing.
    let month = 30 * 24 * 60 * 60 * 1000;
    a.write_raw(json!({ "v": 1, "s": {
        "theme": { "v": first, "t": now() + month },
        "messageSpacing": { "v": "500", "t": 9_000_000_000_000_000_u64 },
        "clock24": { "v": !clock.as_bool().unwrap(), "t": 5 },
    } }))
    .await;
    let after = [
        ("theme", json!(first)),
        ("messageSpacing", json!("200")),
        ("clock24", clock.clone()),
    ];
    a.has(&after).await;
    b.has(&after).await;
    b.set(&[("theme", json!(second))]).await;
    a.has(&[("theme", json!(second))]).await;

    // Emptied by something else: the devices put it back, once or so.
    let before = a.writes() + b.writes();
    a.write_raw(json!({})).await;
    let mut c = Device::new("settings-c", &homeserver, me).await;
    c.has(&[("theme", json!(second)), ("messageSpacing", json!("200"))])
        .await;
    assert_eq!(c.servers(servers).await, a.servers(servers).await);
    let writes = a.writes() + b.writes() - before;
    // The first is the one that emptied it.
    assert!((2..=3).contains(&writes), "{writes} writes");
    a.has(&[("theme", json!(second))]).await;

    for device in [&a, &b, &c] {
        let proxy = &device.proxy;
        assert_eq!(proxy.count("/_matrix/client/v3/sync"), 0);
        assert_eq!(proxy.count_all(&["GET ", "/account_data/chat.dirac.p"]), 0);
        assert_eq!(
            proxy.count("/account_data/chat.dirac.account_settings"),
            0,
            "nothing of the account's own was changed"
        );
    }
    let dirs = [a.dir.clone(), b.dir.clone(), c.dir.clone()];
    drop((a, b, c));
    for dir in dirs {
        let _ = std::fs::remove_dir_all(dir);
    }
}
