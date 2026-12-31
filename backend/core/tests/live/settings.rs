//! The settings an account keeps: they follow it to all of its devices, and
//! what two devices write over each other comes back.

use std::sync::atomic::{AtomicBool, Ordering::SeqCst};

use dirac_core::protocol::settings::{SetSettingsParams, SettingChange};

use super::tokio;
use super::*;

/// The account this test signs in as, which no other test uses (README).
const SETTINGS_ACCOUNT: usize = 95;

/// The account of the test of the encrypted ones, which no other uses.
const PRIVATE_ACCOUNT: usize = 96;

const PREFERENCES: &str = "chat.dirac.preferences";

/// One device of the account, behind a proxy that counts its requests.
pub(super) struct Device {
    ui: Ui,
    account: String,
    settings: u32,
    proxy: Proxy,
    /// Its connections drop.
    away: Arc<AtomicBool>,
    _backend: Backend,
    pub(super) dir: std::path::PathBuf,
}

impl Device {
    pub(super) async fn new(name: &str, homeserver: &str, account: &TestAccount) -> Self {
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

    pub(super) async fn set(&mut self, changes: &[(&str, Value)]) {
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
            .request::<p::SettingsSet>(
                Some(&account),
                SetSettingsParams {
                    changes,
                    later: false,
                },
            )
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

    /// Waits until the settings are as `wanted` says.
    pub(super) async fn until(&mut self, what: &str, wanted: impl Fn(&Value) -> bool) {
        let what = format!("{what} on {}", self.dir.display());
        self.ui
            .wait(self.settings, &what, |settings| {
                wanted(&settings.value).then_some(())
            })
            .await;
    }

    async fn reset_identity(&mut self, password: &str) -> String {
        reset_identity(&mut self.ui, &self.account, password).await
    }

    pub(super) async fn recover(&mut self, key: &str) {
        let account = self.account.clone();
        let key = key.to_owned();
        self.ui
            .request::<p::CryptoRecover>(Some(&account), RecoverParams { key })
            .await;
    }

    fn writes(&self) -> usize {
        self.proxy
            .count_all(&["PUT ", &format!("/account_data/{PREFERENCES}")])
    }
}

/// Resets the account's encryption identity on this device, as the user does,
/// and gives the new recovery key.
pub(super) async fn reset_identity(ui: &mut Ui, account: &str, password: &str) -> String {
    let (key, _) = answer_passwords::<p::CryptoResetIdentity>(
        ui,
        account,
        ResetIdentityParams::default(),
        &[password],
    )
    .await
    .expect("the reset with the password");
    keep_key(ui, account, &key).await;
    key.recovery_key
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
        .expect("this test needs the ninety-fourth account");
    let mut a = Device::new("settings-a", &homeserver, me).await;
    let mut b = Device::new("settings-b", &homeserver, me).await;
    // An earlier run may have left something.
    let earlier = a.ui.replica(a.settings).value["you"]["values"]["theme"].clone();
    let (first, second) = match earlier == "dark" {
        true => ("light", "dark"),
        false => ("dark", "light"),
    };

    // Two changes are one write, and the other device has them.
    let gray = json!(first == "dark");
    a.set(&[("theme", json!(first))]).await;
    a.set(&[("monochrome", gray.clone())]).await;
    a.has(&[("theme", json!(first)), ("monochrome", gray.clone())])
        .await;
    assert_eq!(a.writes(), 1);
    b.has(&[("theme", json!(first)), ("monochrome", gray.clone())])
        .await;
    assert_eq!(b.writes(), 0);

    // A device without a connection keeps its change, and the later one of
    // the same setting stands.
    b.away.store(true, SeqCst);
    b.set(&[
        ("theme", json!("system")),
        ("pictureRows", json!("wrapped")),
    ])
    .await;
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    a.set(&[("theme", json!(second)), ("messageSpacing", json!("200"))])
        .await;
    a.has(&[("theme", json!(second))]).await;
    b.away.store(false, SeqCst);
    let all = [
        ("theme", json!(second)),
        ("pictureRows", json!("wrapped")),
        ("messageSpacing", json!("200")),
        ("monochrome", gray.clone()),
    ];
    a.has(&all).await;
    b.has(&all).await;

    // Both write in the same moment: whichever the homeserver keeps, both
    // changes are there in the end.
    let before = a.writes() + b.writes();
    let (names, markdown) = (json!(first == "dark"), json!(first != "dark"));
    futures_util::join!(
        async { a.set(&[("mentionNames", names.clone())]).await },
        async { b.set(&[("markdown", markdown.clone())]).await }
    );
    let both = [("mentionNames", names), ("markdown", markdown)];
    a.has(&both).await;
    b.has(&both).await;
    let writes = a.writes() + b.writes() - before;
    assert!(writes <= 4, "{writes} writes for two changes");

    // Entries from clocks that are wrong: a month ahead is changed all the
    // same, and a time nothing can have yet counts for nothing.
    let month = 30 * 24 * 60 * 60 * 1000;
    a.write_raw(json!({ "v": 1, "s": {
        "theme": { "v": first, "t": now() + month },
        "messageSpacing": { "v": "500", "t": 9_000_000_000_000_000_u64 },
        "monochrome": { "v": !gray.as_bool().unwrap(), "t": 5 },
    } }))
    .await;
    let after = [
        ("theme", json!(first)),
        ("messageSpacing", json!("200")),
        ("monochrome", gray.clone()),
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

/// Whether nothing of the encrypted settings waits or is locked, and they
/// say `wanted`.
pub(super) fn private_has(settings: &Value, wanted: &[(&str, bool)]) -> bool {
    let part = &settings["accountPrivate"];
    part["waiting"] == false
        && part["locked"].is_null()
        && wanted
            .iter()
            .all(|(key, value)| part["values"][*key] == *value)
}

/// The settings the homeserver must not read: it sees none of them, a device
/// that is not verified neither, and every verified one has them, also after
/// the identity was reset while it was away.
#[tokio::test(flavor = "multi_thread")]
async fn private_settings_follow_the_account_to_verified_devices() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let me = accounts
        .get(PRIVATE_ACCOUNT)
        .expect("this test needs the ninety-fifth account");
    let mut a = Device::new("private-settings-a", &homeserver, me).await;
    let key = a.reset_identity(&me.password).await;
    a.set(&[
        ("activity", json!(false)),
        ("askBeforeLinks", json!(false)),
        ("keyword:kettle", json!(true)),
        ("dateFormat", json!("D MMMM YYYY")),
        ("exploreServer:one.example", json!(true)),
    ])
    .await;
    a.until("the encrypted settings are written", |now| {
        private_has(now, &[("activity", false)]) && now["youPrivate"]["waiting"] == false
    })
    .await;
    let path = format!(
        "/_matrix/client/v3/user/{}/account_data/chat.dirac.private",
        a.account
    );
    let account = a.account.clone();
    let event = raw_get(&mut a.ui, &account, path).await.to_string();
    let secret = ["askBeforeLinks", "dateFormat", "MMMM", "one.example"];
    for word in secret.into_iter().chain(["activity", "keyword", "kettle"]) {
        assert!(!event.contains(word), "{event}");
    }

    // A device that is not verified knows only that there is something: it
    // is careful, and what is changed on it holds there.
    let mut b = Device::new("private-settings-b", &homeserver, me).await;
    b.until("why it cannot read them", |now| {
        let part = &now["accountPrivate"];
        part["locked"] == "unverified" && part["careful"] == true
    })
    .await;
    let shown = b.ui.replica(b.settings).value.clone();
    assert!(shown["accountPrivate"]["values"]["activity"].is_null());
    assert_eq!(shown["keywords"], json!([]));
    b.set(&[("encryptedPreviews", json!(true))]).await;
    b.until("the change holds there", |now| {
        let part = &now["accountPrivate"];
        part["values"]["encryptedPreviews"] == true && part["waiting"] == true
    })
    .await;

    // Verified, it has them all, and the account has its change.
    b.recover(&key).await;
    let all = [("activity", false), ("encryptedPreviews", true)];
    b.until("it reads them", |now| {
        private_has(now, &all)
            && now["keywords"] == json!(["kettle"])
            && now["youPrivate"]["values"]["askBeforeLinks"] == false
            && now["youPrivate"]["values"]["dateFormat"] == "D MMMM YYYY"
            && now["exploreServers"] == json!(["one.example"])
    })
    .await;
    a.until("the first device has the change", |now| {
        private_has(now, &all)
    })
    .await;

    // Both add a server in the same moment: in the end both have both, in
    // the same order.
    futures_util::join!(
        async { a.set(&[("exploreServer:two.example", json!(true))]).await },
        async { b.set(&[("exploreServer:three.example", json!(true))]).await }
    );
    let servers = ["two.example", "three.example"];
    assert_eq!(a.servers(servers).await, b.servers(servers).await);

    let part = &a.ui.replica(a.settings).value["accountPrivate"];
    assert!(
        part["note"].is_null(),
        "nothing to tell before the reset: {part}"
    );

    // The identity is reset while the second device is away.
    b.away.store(true, SeqCst);
    let key = a.reset_identity(&me.password).await;
    a.set(&[("keyword:teapot", json!(true))]).await;
    a.until("they are written for the new identity", |now| {
        private_has(now, &all) && now["keywords"] == json!(["kettle", "teapot"])
    })
    .await;
    let part = &a.ui.replica(a.settings).value["accountPrivate"];
    assert!(part["note"].is_null(), "nothing to tell of it: {part}");
    b.set(&[("activity", json!(true))]).await;
    b.away.store(false, SeqCst);
    b.until(
        "it keeps what it knew, and cannot read the new ones",
        |now| {
            let part = &now["accountPrivate"];
            !part["locked"].is_null()
                && part["values"]["activity"] == true
                && part["values"]["encryptedPreviews"] == true
                && now["keywords"] == json!(["kettle"])
        },
    )
    .await;
    b.recover(&key).await;
    let all = [("activity", true), ("encryptedPreviews", true)];
    for device in [&mut b, &mut a] {
        device
            .until("both changes are everywhere", |now| {
                private_has(now, &all) && now["keywords"] == json!(["kettle", "teapot"])
            })
            .await;
    }

    for device in [&a, &b] {
        let proxy = &device.proxy;
        assert_eq!(proxy.count("/_matrix/client/v3/sync"), 0);
        let reads = proxy.count_all(&["GET ", "/account_data/chat.dirac.private"]);
        // The one of this test.
        assert_eq!(reads, usize::from(std::ptr::eq(device, &a)));
    }
    let dirs = [a.dir.clone(), b.dir.clone()];
    drop((a, b));
    for dir in dirs {
        let _ = std::fs::remove_dir_all(dir);
    }
}
