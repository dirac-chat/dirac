//! Signing in a new device with a QR code, with a device that is signed in:
//! either shows the code and the other scans it.
//!
//! They run where the homeserver offers it: one whose accounts are Matrix
//! Authentication Service's, with a rendezvous of either kind. Each takes an
//! account nobody signed in to yet, since such a homeserver lets no test
//! reset an identity an earlier run left. The user's part on the homeserver's
//! approval page is played here, with the account's password.

use std::{
    collections::BTreeMap,
    sync::atomic::{AtomicBool, AtomicUsize, Ordering},
    time::Duration,
};

use dirac_core::protocol::qr::{
    LinkDeviceParams, LoginQrParams, QrCancelParams, QrCheckCodeParams,
};
use matrix_sdk::reqwest;

use super::tokio;
use super::*;

/// The user in the browser, approving (or declining) the new device.
struct Browser {
    http: reqwest::Client,
    cookies: BTreeMap<String, String>,
}

/// The attributes of the tags named `tag` in a page.
fn tags(page: &str, tag: &str) -> Vec<BTreeMap<String, String>> {
    page.split(&format!("<{tag} "))
        .skip(1)
        .map(|rest| {
            let mut attributes = BTreeMap::new();
            let mut rest = &rest[..rest.find('>').unwrap_or(rest.len())];
            while let Some(at) = rest.find("=\"") {
                let name = rest[..at]
                    .rsplit(char::is_whitespace)
                    .next()
                    .unwrap_or_default();
                let value = &rest[at + 2..];
                let end = value.find('"').unwrap_or(value.len());
                attributes.insert(name.to_owned(), value[..end].replace("&#x2f;", "/"));
                rest = value.get(end + 1..).unwrap_or_default();
            }
            attributes
        })
        .collect()
}

impl Browser {
    fn new() -> Self {
        Self {
            http: reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .unwrap(),
            cookies: BTreeMap::new(),
        }
    }

    /// Opens a page, or sends a form to it, and follows where that leads.
    async fn open(
        &mut self,
        url: &url::Url,
        form: Option<Vec<(String, String)>>,
    ) -> (url::Url, String) {
        let (mut url, mut form) = (url.clone(), form);
        for _ in 0..10 {
            let request = match form.take() {
                Some(form) => self
                    .http
                    .post(url.clone())
                    .header("content-type", "application/x-www-form-urlencoded")
                    .body(
                        url::form_urlencoded::Serializer::new(String::new())
                            .extend_pairs(form)
                            .finish(),
                    ),
                None => self.http.get(url.clone()),
            };
            let cookies = self
                .cookies
                .iter()
                .map(|(name, value)| format!("{name}={value}"))
                .collect::<Vec<_>>()
                .join("; ");
            let answer = request
                .header("cookie", cookies)
                .header("sec-fetch-site", "same-origin")
                .header("sec-fetch-mode", "navigate")
                .header("sec-fetch-dest", "document")
                .send()
                .await
                .expect("the approval page answers");
            for cookie in answer.headers().get_all("set-cookie") {
                let cookie = cookie.to_str().unwrap();
                if let Some((name, value)) = cookie.split(';').next().unwrap().split_once('=') {
                    self.cookies.insert(name.to_owned(), value.to_owned());
                }
            }
            if let Some(next) = answer.headers().get("location") {
                url = url.join(next.to_str().unwrap()).unwrap();
                continue;
            }
            assert!(answer.status().is_success(), "{url}: {}", answer.status());
            return (url, answer.text().await.unwrap());
        }
        panic!("{url} leads nowhere");
    }

    /// Goes through the pages from `url` on as `account`, entering the code
    /// the new device shows, and presses `action` at the end.
    async fn decide(&mut self, url: &str, account: &TestAccount, user_code: &str, action: &str) {
        if url.contains("/_continuwuity/") {
            assert_eq!(action, "consent", "its page has no other button");
            return self.consent_on_continuwuity(url, account).await;
        }
        let token = |page: &str| {
            let field = tags(page, "input")
                .into_iter()
                .find(|input| input.get("name").is_some_and(|name| name == "csrf"))
                .unwrap_or_else(|| panic!("no form in {page}"));
            ("csrf".to_owned(), field["value"].clone())
        };
        let link = url::Url::parse(url).unwrap();
        let sign_in = link.join("/login").unwrap();
        let (_, page) = self.open(&sign_in, None).await;
        let field = |name: &str, value: &str| (name.to_owned(), value.to_owned());
        self.open(
            &sign_in,
            Some(vec![
                token(&page),
                field("username", &account.user),
                field("password", &account.password),
            ]),
        )
        .await;
        let (at, page) = self.open(&link, None).await;
        let (at, page) = if at.path().starts_with("/device/") {
            (at, page)
        } else {
            self.open(&at, Some(vec![token(&page), field("code", user_code)]))
                .await
        };
        assert!(at.path().starts_with("/device/"), "{at} is not the consent");
        self.open(
            &at,
            Some(vec![
                token(&page),
                field("confirm_device", "on"),
                field("action", action),
            ]),
        )
        .await;
    }
}

impl Browser {
    /// Continuwuity's pages: a sign-in, and one button. The address has the
    /// code in it.
    async fn consent_on_continuwuity(&mut self, url: &str, account: &TestAccount) {
        let link = url::Url::parse(url).unwrap();
        let (sign_in, _) = self.open(&link, None).await;
        let field = |name: &str, value: &str| (name.to_owned(), value.to_owned());
        let (at, page) = self
            .open(
                &sign_in,
                Some(vec![
                    field("identifier", &account.user),
                    field("password", &account.password),
                ]),
            )
            .await;
        let hidden: Vec<_> = tags(&page, "input")
            .into_iter()
            .filter(|input| input.get("type").is_some_and(|kind| kind == "hidden"))
            .map(|input| field(&input["name"], &input["value"]))
            .collect();
        assert!(!hidden.is_empty(), "{at} is not the consent: {page}");
        let (_, page) = self.open(&at, Some(hidden)).await;
        assert!(page.contains("Success"), "{page}");
    }
}

/// A device of the test.
struct Device {
    dir: std::path::PathBuf,
    backend: Backend,
    ui: Ui,
    /// The account, or the pending one.
    account: String,
    /// `devices.link` or `auth.qr`.
    flow: u32,
    /// The attempt made last.
    attempt: String,
    /// Whether the homeserver lets a device that is not signed in show a
    /// code.
    shows: bool,
}

/// The homeserver and an account of `DIRAC_TEST_QR_ACCOUNTS`: eight accounts
/// that nobody has signed in to, on a homeserver that offers signing in with
/// a QR code and whose approval page can be reached. None if a new device is
/// to show the code (`new_shows`) and the homeserver does not allow that.
async fn offered(account: usize, new_shows: bool) -> Option<(String, TestAccount)> {
    let (Some((homeserver, _)), Ok(accounts)) = (live(), std::env::var("DIRAC_TEST_QR_ACCOUNTS"))
    else {
        eprintln!("skipped: no accounts for signing in with a QR code");
        return None;
    };
    let accounts: Vec<TestAccount> = serde_json::from_str(&accounts).unwrap();
    assert!(accounts.len() >= 8, "these tests need eight accounts");
    let homeserver = reachable(homeserver).await;
    let device = new_device(&homeserver, "qr-offered")
        .await
        .expect("the homeserver offers signing in with a QR code");
    let shows = device.shows;
    device.close().await;
    if new_shows && !shows {
        eprintln!("skipped: only a device that is signed in shows a code here");
        return None;
    }
    Some((homeserver, accounts[account].clone()))
}

/// The homeserver, or what stands in front of it here where it names itself
/// by an address that this machine does not reach (a test homeserver under a
/// name of its own): everything it says of the sign-in is then under the
/// address it is reached at.
async fn reachable(homeserver: String) -> String {
    let answer = reqwest::Client::new()
        .get(format!(
            "{}/_matrix/client/v1/auth_metadata",
            homeserver.trim_end_matches('/')
        ))
        .send()
        .await
        .expect("the homeserver answers")
        .text()
        .await
        .unwrap();
    let metadata: Value =
        serde_json::from_str(&answer).expect("what it says of its OAuth 2.0 server");
    let endpoint = url::Url::parse(metadata["token_endpoint"].as_str().unwrap()).unwrap();
    let host = endpoint.host_str().unwrap().to_owned();
    if tokio::net::lookup_host((host.as_str(), 443)).await.is_ok() {
        return homeserver;
    }
    let named = endpoint.origin().ascii_serialization();
    let address = Arc::new(std::sync::OnceLock::<String>::new());
    let front = Proxy::start(&homeserver, {
        let address = address.clone();
        move |seen| {
            let names_itself = seen.path.ends_with("/auth_metadata")
                || (seen.method == "POST" && seen.path.ends_with("/oauth2/device"));
            if names_itself {
                return Verdict::Edit(Box::new(through(address.get().unwrap().clone(), &named)));
            }
            Verdict::Forward
        }
    })
    .await;
    address.set(front.url.clone()).unwrap();
    front.url.clone()
}

/// A device that is signed in to the account, verified and with recovery,
/// and the encrypted room it wrote in.
async fn signed_in(homeserver: &str, account: &TestAccount) -> (Device, String) {
    let dir = data_dir("qr-signed-in");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let user = login_patiently(&mut ui, homeserver, account).await;
    delete_every_backup(&mut ui, &user).await;
    let session = ui
        .subscribe::<p::SessionStream>(Some(&user), Empty {})
        .await;
    ui.wait(session, "the first device to sync", |r| {
        (r.value["roomListLoaded"] == true && r.value["verified"].is_boolean()).then_some(())
    })
    .await;
    ui.wait(session, "the first device to be verified", |r| {
        (r.value["verified"] == true).then_some(())
    })
    .await;
    ui.request::<p::CryptoEnableRecovery>(Some(&user), EnableRecoveryParams::default())
        .await;
    ui.wait(session, "recovery to be on", |r| {
        (r.value["recovery"] == "enabled" && r.value["verified"] == true).then_some(())
    })
    .await;
    let room_id = diary(&mut ui, &user).await;
    every_key_backed_up(&mut ui, &user).await;
    let flow = ui
        .subscribe::<p::DevicesLinkStream>(Some(&user), Empty {})
        .await;
    let device = Device {
        dir,
        backend,
        ui,
        account: user,
        flow,
        attempt: String::new(),
        shows: true,
    };
    (device, room_id)
}

/// A device that is not signed in, and what the homeserver offers it.
async fn new_device(homeserver: &str, name: &str) -> Option<Device> {
    let dir = data_dir(name);
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let account = ui
        .request::<p::AccountsBeginLogin>(None, Default::default())
        .await
        .account;
    // The tests side by side may use up what the homeserver allows an address,
    // and it then says nothing about this.
    let mut info = ui.discover(&account, homeserver).await;
    for _ in 0..10 {
        if info.qr_login.is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_secs(4)).await;
        info = ui.discover(&account, homeserver).await;
    }
    let flow = ui
        .subscribe::<p::AuthQrStream>(Some(&account), Empty {})
        .await;
    let device = Device {
        dir,
        backend,
        ui,
        account,
        flow,
        attempt: String::new(),
        shows: info.qr_login.is_some_and(|offered| offered.show),
    };
    if info.qr_login.is_none() {
        device.close().await;
        return None;
    }
    Some(device)
}

impl Device {
    async fn close(self) {
        drop(self.ui);
        self.backend.shutdown().await;
        let _ = std::fs::remove_dir_all(&self.dir);
    }

    fn sign_in(&mut self, homeserver: &str, scanned: Option<Vec<u8>>) -> u32 {
        let account = self.account.clone();
        self.attempt = dirac_core::util::random_id();
        self.ui.start::<p::AuthLoginQr>(
            Some(&account),
            LoginQrParams {
                attempt: self.attempt.clone(),
                server: homeserver.to_owned(),
                scanned,
                device_name: Some("Test tablet".to_owned()),
            },
        )
    }

    fn link(&mut self, scanned: Option<Vec<u8>>) -> u32 {
        let account = self.account.clone();
        self.attempt = dirac_core::util::random_id();
        self.ui.start::<p::DevicesLink>(
            Some(&account),
            LinkDeviceParams {
                attempt: self.attempt.clone(),
                scanned,
            },
        )
    }

    /// Waits for a phase of the sign-in, and returns what is shown then.
    async fn phase(&mut self, phase: &str) -> Value {
        let what = format!("the sign-in to be at {phase}");
        let attempt = self.attempt.clone();
        self.ui
            .wait(self.flow, &what, |r| {
                // What the stream still says of the attempt before.
                if r.value["attempt"] != attempt.as_str() {
                    return None;
                }
                assert!(
                    phase == "failed" || r.value["phase"] != "failed",
                    "the sign-in failed before {phase}: {}",
                    r.value
                );
                (r.value["phase"] == phase).then(|| r.value.clone())
            })
            .await
    }

    async fn cancel(&mut self, signing_in: bool) {
        let account = self.account.clone();
        let params = QrCancelParams {
            attempt: self.attempt.clone(),
        };
        if signing_in {
            self.ui
                .request::<p::AuthQrCancel>(Some(&account), params)
                .await;
        } else {
            self.ui
                .request::<p::DevicesLinkCancel>(Some(&account), params)
                .await;
        }
    }

    async fn enter_there(&mut self, digits: &str, signing_in: bool) {
        let account = self.account.clone();
        let params = QrCheckCodeParams {
            attempt: self.attempt.clone(),
            code: digits.to_owned(),
        };
        if signing_in {
            self.ui
                .request::<p::AuthQrCheckCode>(Some(&account), params)
                .await;
        } else {
            self.ui
                .request::<p::DevicesLinkCheckCode>(Some(&account), params)
                .await;
        }
    }

    /// Waits until the signed-in account of this device is verified with
    /// every key of the account, and reads what another device wrote.
    async fn holds_the_keys(&mut self, room_id: &str) {
        let user = self.account.clone();
        let session = self
            .ui
            .subscribe::<p::SessionStream>(Some(&user), Empty {})
            .await;
        self.ui
            .wait(session, "the new device to be verified", |r| {
                (r.value["verified"] == true && r.value["recovery"] == "enabled").then_some(())
            })
            .await;
        let rooms = self.ui.subscribe::<p::Rooms>(Some(&user), Empty {}).await;
        self.ui
            .wait(rooms, "the new device to have the room", |r| {
                r.keyed.get(room_id).map(|_| ())
            })
            .await;
        read_diary(&mut self.ui, &user, room_id).await;
    }
}

fn text(value: &Value) -> String {
    value
        .as_str()
        .unwrap_or_else(|| panic!("a text in {value}"))
        .to_owned()
}

/// The code a device shows; a code that another took the place of, when
/// `replaced`, as a camera that was still on it reads.
async fn shown_code(device: &mut Device, replaced: bool) -> Vec<u8> {
    let code = device.phase("showCode").await["code"].clone();
    if replaced {
        // As long as the homeserver's mailbox allows, at most 100 seconds.
        let flow = device.flow;
        device
            .ui
            .done_within(Duration::from_secs(130), "the next code", |ui| {
                let now = &ui.replica(flow).value;
                assert_eq!(now["phase"], "showCode", "{now}");
                (now["code"] != code).then_some(())
            })
            .await
            .expect("the next code takes the place of the first");
    }
    scan(&code)
}

/// The two devices once the code of one was scanned by the other and the
/// digits entered: waiting for the user's approval. Returns the commands'
/// requests, of the signed-in device and of the new one.
async fn up_to_the_approval(
    old: &mut Device,
    new: &mut Device,
    homeserver: &str,
    new_shows: bool,
    replaced: bool,
) -> (u32, u32) {
    if new_shows {
        let login = new.sign_in(homeserver, None);
        let code = shown_code(new, replaced).await;
        let link = old.link(Some(code));
        let digits = text(&old.phase("showCheckCode").await["checkCode"]);
        new.phase("enterCheckCode").await;
        new.enter_there(&digits, true).await;
        (link, login)
    } else {
        let link = old.link(None);
        let code = shown_code(old, replaced).await;
        let login = new.sign_in(homeserver, Some(code));
        let digits = text(&new.phase("showCheckCode").await["checkCode"]);
        old.phase("enterCheckCode").await;
        old.enter_there(&digits, false).await;
        (link, login)
    }
}

/// A whole sign-in, up to a new device that is verified and reads what was
/// written before it was there, on a session that renews by itself, is
/// there after a restart and ends with a sign-out.
async fn signs_in(account: usize, new_shows: bool) {
    let Some((homeserver, account)) = offered(account, new_shows).await else {
        return;
    };
    let (mut old, room_id) = signed_in(&homeserver, &account).await;
    let user = old.account.clone();
    let offered = old
        .ui
        .request::<p::DevicesLinkSupport>(Some(&user), Empty {})
        .await;
    assert!(offered.is_some_and(|offered| offered.show));
    let mut new = new_device(&homeserver, "qr-new").await.expect("offered");
    let (link, login) = up_to_the_approval(&mut old, &mut new, &homeserver, new_shows, true).await;

    let page = text(&old.phase("approve").await["approvalUrl"]);
    let user_code = text(&new.phase("approve").await["userCode"]);
    Browser::new()
        .decide(&page, &account, &user_code, "consent")
        .await;

    // Both have to go on at once: each waits for the other.
    let (linked, signed_in) = tokio::join!(
        old.ui.answer::<p::DevicesLink>(link),
        new.ui.answer::<p::AuthLoginQr>(login)
    );
    linked.expect("the signed-in device signs the new one in");
    let signed_in = signed_in.expect("the new device is signed in");
    assert_eq!(signed_in.account, user);
    old.phase("done").await;
    assert!(!signed_in.switched);
    new.account = signed_in.account;
    new.holds_the_keys(&room_id).await;

    // The signed-in device lists it, verified and under its name.
    let devices = old.ui.subscribe::<p::Devices>(Some(&user), Empty {}).await;
    old.ui
        .wait(devices, "the new device to be listed as verified", |r| {
            r.value["devices"]
                .as_array()?
                .iter()
                .find(|d| d["deviceId"] == signed_in.device_id.as_str())
                .filter(|d| d["verified"] == true && d["displayName"] == "Test tablet")
                .map(|_| ())
        })
        .await;

    // Its access tokens run out (after 35 seconds on the test homeserver),
    // and it stays signed in.
    assert!(
        !stored_session(&new.dir).contains("secrets"),
        "no key stays in the stored session"
    );
    let first = stored_session(&new.dir);
    let until = std::time::Instant::now() + Duration::from_secs(80);
    while std::time::Instant::now() < until {
        assert_eq!(
            device_id_of(&mut new.ui, &user).await,
            signed_in.device_id,
            "the new device is signed in"
        );
        tokio::time::sleep(Duration::from_secs(5)).await;
    }
    // Continuwuity's last an hour, which nobody waits for here.
    assert!(
        stored_session(&new.dir) != first || page.contains("/_continuwuity/"),
        "the session was renewed, or this shows nothing"
    );

    // And after a restart.
    drop(new.ui);
    new.backend.shutdown().await;
    let (backend, mut ui) = restart(&new.dir, &user).await;
    assert_eq!(device_id_of(&mut ui, &user).await, signed_in.device_id);

    // Signed out, it is gone from the account.
    ui.request::<p::AuthLogout>(Some(&user), Default::default())
        .await;
    old.ui
        .wait(devices, "the signed-out device to be gone", |r| {
            r.value["devices"]
                .as_array()?
                .iter()
                .all(|d| d["deviceId"] != signed_in.device_id.as_str())
                .then_some(())
        })
        .await;
    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&new.dir);
    old.close().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_new_device_that_shows_the_code_is_signed_in_and_verified() {
    signs_in(0, true).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_new_device_that_scans_the_code_is_signed_in_and_verified() {
    signs_in(1, false).await;
}

async fn failure(device: &mut Device) -> String {
    text(&device.phase("failed").await["failure"])
}

/// Every way a sign-in ends without one: both devices say so, nothing is
/// left waiting, and the next try works on the same screen.
#[tokio::test(flavor = "multi_thread")]
async fn a_sign_in_that_is_stopped_ends_on_both_devices() {
    let Some((homeserver, account)) = offered(2, true).await else {
        return;
    };
    let (mut old, _) = signed_in(&homeserver, &account).await;
    let user = old.account.clone();
    let mut new = new_device(&homeserver, "qr-stopped")
        .await
        .expect("offered");
    let pending = new.account.clone();

    // Canceled before anyone scanned the code.
    let login = new.sign_in(&homeserver, None);
    new.phase("showCode").await;
    new.cancel(true).await;
    assert_eq!(failure(&mut new).await, "cancelled");
    let error = new.ui.answer::<p::AuthLoginQr>(login).await.unwrap_err();
    assert_eq!(error.code, ErrorCode::Cancelled);

    // Canceled before it began.
    let early = "canceled early".to_owned();
    new.ui
        .request::<p::AuthQrCancel>(
            Some(&pending),
            QrCancelParams {
                attempt: early.clone(),
            },
        )
        .await;
    let error = new
        .ui
        .try_request::<p::AuthLoginQr>(
            Some(&pending),
            LoginQrParams {
                attempt: early,
                server: homeserver.clone(),
                scanned: None,
                device_name: None,
            },
        )
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Cancelled);

    // Not a code of a sign-in, and one of a device in the same position.
    let link = old.link(Some(b"https://example.org/".to_vec()));
    assert_eq!(failure(&mut old).await, "notACode");
    assert!(old.ui.answer::<p::DevicesLink>(link).await.is_err());
    let shown = old.link(None);
    let own = scan(&old.phase("showCode").await["code"]);
    let replaced = old.attempt.clone();
    let link = old.link(Some(own));
    // A late word about the attempt before does nothing to this one.
    old.ui
        .request::<p::DevicesLinkCancel>(Some(&user), QrCancelParams { attempt: replaced })
        .await;
    assert_eq!(failure(&mut old).await, "sameSide");
    assert!(old.ui.answer::<p::DevicesLink>(shown).await.is_err());
    assert!(old.ui.answer::<p::DevicesLink>(link).await.is_err());

    // The wrong digits.
    for new_shows in [true, false] {
        let (login, link) = if new_shows {
            let login = new.sign_in(&homeserver, None);
            let code = scan(&new.phase("showCode").await["code"]);
            (login, old.link(Some(code)))
        } else {
            let link = old.link(None);
            let code = scan(&old.phase("showCode").await["code"]);
            (new.sign_in(&homeserver, Some(code)), link)
        };
        let (shows, enters) = if new_shows {
            (&mut old, &mut new)
        } else {
            (&mut new, &mut old)
        };
        let digits: u32 = text(&shows.phase("showCheckCode").await["checkCode"])
            .parse()
            .unwrap();
        enters.phase("enterCheckCode").await;
        enters
            .enter_there(&format!("{:02}", (digits + 1) % 100), new_shows)
            .await;
        assert_eq!(failure(enters).await, "wrongCheckCode");
        assert_eq!(failure(shows).await, "stopped");
        assert!(new.ui.answer::<p::AuthLoginQr>(login).await.is_err());
        assert!(old.ui.answer::<p::DevicesLink>(link).await.is_err());
    }

    // Canceled by either while the user is to approve it.
    for (new_shows, new_cancels) in [(true, true), (false, false), (true, false)] {
        let (link, login) =
            up_to_the_approval(&mut old, &mut new, &homeserver, new_shows, false).await;
        old.phase("approve").await;
        new.phase("approve").await;
        // Both wait for the homeserver from here.
        tokio::time::sleep(Duration::from_secs(6)).await;
        let (cancels, hears) = if new_cancels {
            new.cancel(true).await;
            (&mut new, &mut old)
        } else {
            old.cancel(false).await;
            (&mut old, &mut new)
        };
        assert_eq!(failure(cancels).await, "cancelled");
        assert_eq!(failure(hears).await, "stopped");
        assert!(new.ui.answer::<p::AuthLoginQr>(login).await.is_err());
        assert!(old.ui.answer::<p::DevicesLink>(link).await.is_err());
    }

    // Declined on the homeserver's page, where it has a button for that.
    let (link, login) = up_to_the_approval(&mut old, &mut new, &homeserver, true, false).await;
    let page = text(&old.phase("approve").await["approvalUrl"]);
    let user_code = text(&new.phase("approve").await["userCode"]);
    if page.contains("/_continuwuity/") {
        old.cancel(false).await;
    } else {
        Browser::new()
            .decide(&page, &account, &user_code, "reject")
            .await;
        assert_eq!(failure(&mut new).await, "declined");
        assert_eq!(failure(&mut old).await, "declined");
    }
    assert!(new.ui.answer::<p::AuthLoginQr>(login).await.is_err());
    assert!(old.ui.answer::<p::DevicesLink>(link).await.is_err());

    // The account has no device more than it had.
    let devices = raw_get(&mut old.ui, &user, "/_matrix/client/v3/devices".to_owned()).await;
    let names: Vec<_> = devices["devices"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|device| device["display_name"] == "Test tablet")
        .collect();
    assert!(names.is_empty(), "{names:?}");

    // The window of the new device closes: the other is told.
    let (_, _) = up_to_the_approval(&mut old, &mut new, &homeserver, true, false).await;
    old.phase("approve").await;
    new.phase("approve").await;
    let closed = std::time::Instant::now();
    new.ui.close();
    assert_eq!(failure(&mut old).await, "stopped");
    assert!(
        closed.elapsed() < Duration::from_secs(20),
        "it is told, and does not wait for the sign-in to run out"
    );
    new.backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&new.dir);
    old.close().await;
}

/// A homeserver whose addresses for the sign-in are all `proxy`'s.
fn through(proxy: String, homeserver: &str) -> impl Fn(u16, Value) -> (u16, Value) + use<> {
    let homeserver = homeserver.trim_end_matches('/').to_owned();
    move |status, body| {
        let body = body.to_string().replace(&homeserver, &proxy);
        (status, serde_json::from_str(&body).unwrap())
    }
}

/// A code that runs out before anyone scanned it gives way to a new one,
/// and what is on the screen is always one that works.
#[tokio::test(flavor = "multi_thread")]
async fn a_code_that_runs_out_is_replaced() {
    let Some((homeserver, _)) = offered(3, true).await else {
        return;
    };
    let over = Arc::new(AtomicBool::new(false));
    let made = Arc::new(AtomicUsize::new(0));
    let address = Arc::new(std::sync::OnceLock::<String>::new());
    let proxy = Proxy::start(&homeserver, {
        let (over, made, address) = (over.clone(), made.clone(), address.clone());
        let homeserver = homeserver.clone();
        move |seen| {
            if !seen.path.contains("rendezvous") {
                return Verdict::Forward;
            }
            if seen.method == "POST" {
                over.store(false, Ordering::SeqCst);
                made.fetch_add(1, Ordering::SeqCst);
                let address = address.get().unwrap().clone();
                return Verdict::Edit(Box::new(through(address, &homeserver)));
            }
            if seen.method == "GET"
                && !seen.path.ends_with("rendezvous")
                && over.load(Ordering::SeqCst)
            {
                return Verdict::Answer(
                    404,
                    json!({ "errcode": "M_NOT_FOUND", "error": "no such session" }),
                );
            }
            Verdict::Forward
        }
    })
    .await;
    address.set(proxy.url.clone()).unwrap();
    let mut new = new_device(&proxy.url, "qr-runs-out")
        .await
        .expect("offered");
    let login = new.sign_in(&proxy.url, None);
    let first = new.phase("showCode").await;
    over.store(true, Ordering::SeqCst);
    let second = new
        .ui
        .wait(new.flow, "another code", |r| {
            assert_eq!(r.value["phase"], "showCode", "the code stays on the screen");
            (r.value["code"] != first["code"]).then(|| r.value.clone())
        })
        .await;
    assert_eq!(second["attempt"], first["attempt"]);
    assert_eq!(made.load(Ordering::SeqCst), 2);
    new.cancel(true).await;
    assert!(new.ui.answer::<p::AuthLoginQr>(login).await.is_err());
    new.close().await;
}

/// The sign-in lasts through a renewal whose answer was lost on its way:
/// the homeserver renewed the session, and the device never heard.
#[tokio::test(flavor = "multi_thread")]
async fn a_renewal_lost_on_its_way_does_not_end_the_sign_in() {
    let Some((homeserver, account)) = offered(4, true).await else {
        return;
    };
    let lost = Arc::new(AtomicUsize::new(0));
    let renewed = Arc::new(AtomicUsize::new(0));
    let address = Arc::new(std::sync::OnceLock::<String>::new());
    let proxy = Proxy::start(&homeserver, {
        let (lost, renewed, address) = (lost.clone(), renewed.clone(), address.clone());
        let homeserver = homeserver.clone();
        move |seen| {
            if seen.path.ends_with("/auth_metadata") {
                let address = address.get().unwrap().clone();
                let token = through(address, &homeserver);
                return Verdict::Edit(Box::new(move |status, mut body| {
                    let endpoint = token(status, body["token_endpoint"].take()).1;
                    body["token_endpoint"] = endpoint;
                    (status, body)
                }));
            }
            let renewal = seen.path.contains("/token")
                && url::form_urlencoded::parse(seen.raw)
                    .any(|(name, value)| name == "grant_type" && value == "refresh_token");
            if !renewal {
                return Verdict::Forward;
            }
            // Every first try of a renewal is lost.
            if renewed.fetch_add(1, Ordering::SeqCst) % 2 == 0 {
                let lost = lost.clone();
                return Verdict::Edit(Box::new(move |status, _| {
                    assert_eq!(status, 200);
                    lost.fetch_add(1, Ordering::SeqCst);
                    (502, json!({ "error": "Bad gateway" }))
                }));
            }
            Verdict::Forward
        }
    })
    .await;
    address.set(proxy.url.clone()).unwrap();
    // The device that is signed in names the homeserver to the new one.
    let (mut old, room_id) = signed_in(&proxy.url, &account).await;
    let mut new = new_device(&proxy.url, "qr-renewal").await.expect("offered");
    let (link, login) = up_to_the_approval(&mut old, &mut new, &proxy.url, true, false).await;
    let page = text(&old.phase("approve").await["approvalUrl"]);
    let user_code = text(&new.phase("approve").await["userCode"]);
    Browser::new()
        .decide(&page, &account, &user_code, "consent")
        .await;
    let (linked, signed_in) = tokio::join!(
        old.ui.answer::<p::DevicesLink>(link),
        new.ui.answer::<p::AuthLoginQr>(login)
    );
    linked.expect("the signed-in device signs the new one in");
    new.account = signed_in.expect("the new device is signed in").account;
    let user = new.account.clone();
    new.holds_the_keys(&room_id).await;
    if page.contains("/_continuwuity/") {
        eprintln!("skipped: the access tokens of this homeserver last an hour");
        new.close().await;
        old.close().await;
        return;
    }
    let accounts = new.ui.subscribe::<p::Accounts>(None, Empty {}).await;
    let until = std::time::Instant::now() + Duration::from_secs(120);
    while std::time::Instant::now() < until {
        let _ = raw_get(
            &mut new.ui,
            &user,
            "/_matrix/client/v3/account/whoami".to_owned(),
        )
        .await;
        let summary = &new.ui.replica(accounts).keyed[&user];
        assert!(summary["attention"].is_null(), "{summary}");
        tokio::time::sleep(Duration::from_secs(3)).await;
    }
    assert!(lost.load(Ordering::SeqCst) >= 2, "renewals were lost");
    device_id_of(&mut new.ui, &user).await;
    new.close().await;
    old.close().await;
}

/// An account this device has already is not signed in twice: the new
/// session is ended, and the UI goes to the account.
#[tokio::test(flavor = "multi_thread")]
async fn an_account_that_is_there_already_is_gone_to() {
    let Some((homeserver, account)) = offered(5, true).await else {
        return;
    };
    let (mut old, _) = signed_in(&homeserver, &account).await;
    let user = old.account.clone();
    let device_id = device_id_of(&mut old.ui, &user).await;
    let pending = old
        .ui
        .request::<p::AccountsBeginLogin>(None, Default::default())
        .await
        .account;
    old.ui.discover(&pending, &homeserver).await;
    let flow = old
        .ui
        .subscribe::<p::AuthQrStream>(Some(&pending), Empty {})
        .await;
    let login = old.ui.start::<p::AuthLoginQr>(
        Some(&pending),
        LoginQrParams {
            attempt: "into the account".to_owned(),
            server: homeserver.clone(),
            scanned: None,
            device_name: None,
        },
    );
    let code = old
        .ui
        .wait(flow, "the code", |r| {
            (r.value["phase"] == "showCode").then(|| r.value["code"].clone())
        })
        .await;
    let link = old.link(Some(scan(&code)));
    let digits = text(&old.phase("showCheckCode").await["checkCode"]);
    old.ui
        .wait(flow, "the digits to be asked for", |r| {
            (r.value["phase"] == "enterCheckCode").then_some(())
        })
        .await;
    old.ui
        .request::<p::AuthQrCheckCode>(
            Some(&pending),
            QrCheckCodeParams {
                attempt: "into the account".to_owned(),
                code: digits,
            },
        )
        .await;
    let page = text(&old.phase("approve").await["approvalUrl"]);
    let user_code = old
        .ui
        .wait(flow, "the code for the approval", |r| {
            r.value["userCode"].as_str().map(str::to_owned)
        })
        .await;
    Browser::new()
        .decide(&page, &account, &user_code, "consent")
        .await;
    let signed_in = old
        .ui
        .answer::<p::AuthLoginQr>(login)
        .await
        .expect("it goes to the account");
    let _ = old.ui.answer::<p::DevicesLink>(link).await;
    assert!(signed_in.switched);
    assert_eq!(signed_in.account, user);
    assert_eq!(device_id_of(&mut old.ui, &user).await, device_id);
    old.close().await;
}
