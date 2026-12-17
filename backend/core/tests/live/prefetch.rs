//! The media pre-fetch, against a real homeserver: what another account
//! posts is fetched into the host's pre-fetch store as it arrives,
//! thumbnails first; a redaction deletes it; the own account's media is not
//! fetched; a homeserver that answers 429 or does not answer is given room.
//!
//! The store's bookkeeping is in the clear here (these tests build SQLite
//! without SQLCipher); its files are sealed, but in the test of a host
//! without a store key.

use super::tokio;
use super::*;

/// The accounts only these tests use. The presence tests count what reaches
/// theirs (`PRESENCE_ACCOUNTS`), and a Dirac signed in here tells presence
/// and joins rooms, so these tests keep to accounts of their own.
const PREFETCH_ACCOUNTS: std::ops::Range<usize> = 34..39;
use dirac_core::{
    host::Host as _,
    prefetch::{Format, Pool, Service, Settings, meter::Period, thumbnail as worker},
    protocol::timeline::AttachmentThumbnail,
    store_key::StoreKey,
};
use std::time::{Duration, Instant};

/// A backend whose host pre-fetches, and its pre-fetch.
async fn start_prefetching(dir: &std::path::PathBuf) -> (Backend, Arc<DirHost>, Arc<Service>) {
    let key = StoreKey::generate().unwrap();
    let host = Arc::new(
        DirHost::new(dir, "Dirac test")
            .with_prefetch_for_tests(&key)
            .expect("the pre-fetch opens"),
    );
    let service = host.prefetch().expect("the host pre-fetches");
    service
        .set_settings(Settings {
            enabled: true,
            ..Settings::default()
        })
        .unwrap();
    let backend = Backend::start(host.clone()).await.expect("backend starts");
    (backend, host, service)
}

/// A PNG of `width` × `height` pixels, uncompressed: a real picture the
/// homeserver can make a thumbnail of.
fn png(width: u32, height: u32, seed: u8) -> Vec<u8> {
    fn crc(bytes: &[u8]) -> u32 {
        let mut c = 0xffff_ffffu32;
        for b in bytes {
            c ^= u32::from(*b);
            for _ in 0..8 {
                c = if c & 1 != 0 {
                    0xedb8_8320 ^ (c >> 1)
                } else {
                    c >> 1
                };
            }
        }
        !c
    }
    fn chunk(out: &mut Vec<u8>, kind: &[u8], data: &[u8]) {
        out.extend_from_slice(&(data.len() as u32).to_be_bytes());
        let mut body = kind.to_vec();
        body.extend_from_slice(data);
        out.extend_from_slice(&body);
        out.extend_from_slice(&crc(&body).to_be_bytes());
    }
    let mut raw = Vec::new();
    for y in 0..height {
        raw.push(0);
        for x in 0..width {
            raw.extend_from_slice(&[(x as u8) ^ seed, (y as u8).wrapping_add(seed), seed]);
        }
    }
    // zlib with stored blocks.
    let mut z = vec![0x78, 0x01];
    for (n, block) in raw.chunks(65_535).enumerate() {
        let last = (n + 1) * 65_535 >= raw.len();
        z.push(u8::from(last));
        z.extend_from_slice(&(block.len() as u16).to_le_bytes());
        z.extend_from_slice(&(!(block.len() as u16)).to_le_bytes());
        z.extend_from_slice(block);
    }
    let (mut a, mut b) = (1u32, 0u32);
    for byte in &raw {
        a = (a + u32::from(*byte)) % 65_521;
        b = (b + a) % 65_521;
    }
    z.extend_from_slice(&((b << 16) | a).to_be_bytes());
    let mut out = b"\x89PNG\r\n\x1a\n".to_vec();
    let mut header = Vec::new();
    header.extend_from_slice(&width.to_be_bytes());
    header.extend_from_slice(&height.to_be_bytes());
    header.extend_from_slice(&[8, 2, 0, 0, 0]);
    chunk(&mut out, b"IHDR", &header);
    chunk(&mut out, b"IDAT", &z);
    chunk(&mut out, b"IEND", &[]);
    out
}

async fn upload(ui: &mut Ui, host: &DirHost, account: &str, name: &str, bytes: Vec<u8>) -> String {
    host.put_file(name, bytes);
    ui.request::<p::MediaUpload>(
        Some(account),
        UploadParams {
            file: FileRef {
                id: name.to_owned(),
            },
            mime_type: "image/png".to_owned(),
            progress: None,
        },
    )
    .await
    .url
}

fn send(room_id: &str, content: Value) -> SendParams {
    SendParams {
        room_id: room_id.to_owned(),
        focus: Focus::Live,
        show_hidden: false,
        content,
        event_type: None,
        reply_to: None,
        txn_id: None,
    }
}

/// Waits until `has` holds, polling the store.
async fn until_stored(what: &str, mut has: impl FnMut() -> bool) -> Duration {
    let started = Instant::now();
    while !has() {
        assert!(
            started.elapsed() < PATIENCE,
            "{what}: not pre-fetched in time"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    started.elapsed()
}

fn stored(service: &Service, account: &str, mxc: &str, format: &Format) -> bool {
    service.store().has(account, mxc, format).unwrap()
}

const TIMELINE: Format = Format::Thumbnail {
    crop: false,
    width: 600,
    height: 800,
};

#[tokio::test(flavor = "multi_thread")]
async fn media_others_post_is_prefetched_as_it_arrives() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(
        accounts.len() >= PREFETCH_ACCOUNTS.end,
        "this test needs accounts {PREFETCH_ACCOUNTS:?}"
    );
    let sender_dir = data_dir("prefetch-sender");
    let (sender_backend, sender_host) = start_with_host(&sender_dir).await;
    let mut sender_ui = Ui::connect(&sender_backend);
    let sender = login(
        &mut sender_ui,
        &homeserver,
        &accounts[PREFETCH_ACCOUNTS.start + 1],
    )
    .await;
    let dir = data_dir("prefetch");
    let (backend, host, service) = start_prefetching(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &homeserver, &accounts[PREFETCH_ACCOUNTS.start]).await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;

    // A plain room: a picture with its own thumbnail, and one without,
    // whose thumbnail the homeserver makes.
    let room_id = joined_from_invitation(
        &mut sender_ui,
        &mut ui,
        (&sender, &me),
        rooms,
        json!({ "name": "Gallery" }),
    )
    .await;
    let picture = upload(&mut sender_ui, &sender_host, &sender, "p1", png(64, 48, 1)).await;
    let thumb = upload(&mut sender_ui, &sender_host, &sender, "t1", png(16, 12, 2)).await;
    let bare = upload(
        &mut sender_ui,
        &sender_host,
        &sender,
        "p2",
        png(1200, 900, 3),
    )
    .await;
    let sent_at = Instant::now();
    sender_ui
        .request::<p::TimelineSend>(
            Some(&sender),
            send(
                &room_id,
                json!({
                    "msgtype": "m.image", "body": "p1.png", "url": picture,
                    "info": { "mimetype": "image/png", "w": 64, "h": 48,
                              "thumbnail_url": thumb,
                              "thumbnail_info": { "mimetype": "image/png", "w": 16, "h": 12 } },
                }),
            ),
        )
        .await;
    sender_ui
        .request::<p::TimelineSend>(
            Some(&sender),
            send(
                &room_id,
                json!({ "msgtype": "m.image", "body": "p2.png", "url": bare,
                        "info": { "mimetype": "image/png", "w": 1200, "h": 900 } }),
            ),
        )
        .await;
    let thumb_took = until_stored("the event's thumbnail", || {
        stored(&service, &me, &thumb, &Format::File)
    })
    .await;
    until_stored("the picture", || {
        stored(&service, &me, &picture, &Format::File)
    })
    .await;
    until_stored("the homeserver's thumbnail", || {
        stored(&service, &me, &bare, &TIMELINE)
    })
    .await;
    until_stored("the picture without a thumbnail", || {
        stored(&service, &me, &bare, &Format::File)
    })
    .await;
    eprintln!(
        "pre-fetched: thumbnail {thumb_took:?} after it was looked for, all {:?} after sending",
        sent_at.elapsed()
    );
    // A smaller timeline thumbnail (a window at a pixel ratio of 1) is
    // answered by the one kept.
    assert!(stored(
        &service,
        &me,
        &bare,
        &Format::Thumbnail {
            crop: false,
            width: 300,
            height: 400
        }
    ));
    let usage = service.store().usage();
    assert_eq!(usage[Pool::Thumb as usize].entries, 2);
    assert_eq!(usage[Pool::Full as usize].entries, 2);
    assert!(service.used(Period::Hour) > 0, "what came in is counted");

    // The account's own pictures are not fetched.
    let own = upload(&mut ui, &host, &me, "own", png(8, 8, 4)).await;
    ui.request::<p::TimelineSend>(
        Some(&me),
        send(
            &room_id,
            json!({ "msgtype": "m.image", "body": "own.png", "url": own }),
        ),
    )
    .await;

    // An encrypted room: the files are kept as the homeserver has them.
    let secret_room = joined_from_invitation(
        &mut sender_ui,
        &mut ui,
        (&sender, &me),
        rooms,
        json!({
            "name": "Vault",
            "initial_state": [{
                "type": "m.room.encryption", "state_key": "",
                "content": { "algorithm": "m.megolm.v1.aes-sha2" },
            }],
        }),
    )
    .await;
    let sender_timeline = sender_ui
        .subscribe::<p::Timeline>(Some(&sender), live_timeline(&secret_room))
        .await;
    sender_host.put_file("secret", png(80, 60, 5));
    sender_host.put_file("secret-thumb", png(20, 15, 6));
    sender_ui
        .request::<p::TimelineSendAttachment>(
            Some(&sender),
            SendAttachmentParams {
                room_id: secret_room.clone(),
                focus: Focus::Live,
                show_hidden: false,
                file: FileRef {
                    id: "secret".to_owned(),
                },
                filename: "secret.png".to_owned(),
                mime_type: "image/png".to_owned(),
                content: json!({ "info": { "w": 80, "h": 60 } }),
                thumbnail: Some(AttachmentThumbnail {
                    file: FileRef {
                        id: "secret-thumb".to_owned(),
                    },
                    mime_type: "image/png".to_owned(),
                    width: 20,
                    height: 15,
                }),
                reply_to: None,
                txn_id: None,
                direct: None,
            },
        )
        .await;
    let (file_url, thumb_url, item_id, file_json) = sender_ui
        .wait(sender_timeline, "the encrypted picture sent", |r| {
            let item = r.list.iter().find(|item| {
                item["body"]["content"]["body"] == "secret.png" && item["eventId"].is_string()
            })?;
            let content = &item["body"]["content"];
            Some((
                content["file"]["url"].as_str()?.to_owned(),
                content["info"]["thumbnail_file"]["url"]
                    .as_str()?
                    .to_owned(),
                item["id"].as_str()?.to_owned(),
                content["file"].clone(),
            ))
        })
        .await;
    until_stored("the encrypted thumbnail", || {
        stored(&service, &me, &thumb_url, &Format::File)
    })
    .await;
    until_stored("the encrypted picture", || {
        stored(&service, &me, &file_url, &Format::File)
    })
    .await;
    // Kept as sent: what the store holds is the ciphertext, not the picture.
    let kept = service
        .store()
        .get(&me, &file_url, &Format::File, 0)
        .unwrap()
        .unwrap();
    assert!(kept.encrypted);
    assert!(!kept.body.starts_with(b"\x89PNG"), "kept encrypted");
    // The media route answers from it, decrypted with the event's key.
    let encrypted = MediaRequestParameters {
        source: MediaSource::Encrypted(Box::new(
            serde_json::from_value(file_json.clone()).unwrap(),
        )),
        format: MediaFormat::File,
    };
    let started = Instant::now();
    let opened = backend.media_content(&me, &encrypted).await.unwrap();
    eprintln!(
        "an encrypted picture from the pre-fetch in {:?}",
        started.elapsed()
    );
    assert_eq!(opened, png(80, 60, 5));
    // A key that is not the event's opens nothing from it: the homeserver
    // is asked, and its answer does not open with it either.
    let mut wrong = file_json.clone();
    wrong["key"]["k"] = json!("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
    let wrong = MediaRequestParameters {
        source: MediaSource::Encrypted(Box::new(serde_json::from_value(wrong).unwrap())),
        format: MediaFormat::File,
    };
    if let Ok(body) = backend.media_content(&me, &wrong).await {
        assert_ne!(body, png(80, 60, 5));
    }

    // A redaction deletes what was kept of the event at once.
    sender_ui
        .request::<p::TimelineRedact>(
            Some(&sender),
            RedactParams {
                room_id: secret_room.clone(),
                focus: Focus::Live,
                show_hidden: false,
                item_id,
                reason: None,
            },
        )
        .await;
    until_stored("the redacted picture to be gone", || {
        !stored(&service, &me, &file_url, &Format::File)
            && !stored(&service, &me, &thumb_url, &Format::File)
    })
    .await;

    // Switched off, nothing new is fetched.
    service.set_settings(Settings::default()).unwrap();
    let late = upload(&mut sender_ui, &sender_host, &sender, "p3", png(32, 32, 7)).await;
    sender_ui
        .request::<p::TimelineSend>(
            Some(&sender),
            send(
                &room_id,
                json!({ "msgtype": "m.image", "body": "p3.png", "url": late }),
            ),
        )
        .await;
    tokio::time::sleep(Duration::from_secs(5)).await;
    assert!(
        !stored(&service, &me, &late, &Format::File),
        "off fetches nothing"
    );
    assert!(
        !stored(&service, &me, &own, &Format::File),
        "own media is not fetched"
    );
    assert!(!stored(&service, &me, &own, &TIMELINE));

    // Signing out deletes everything kept for the account.
    assert!(service.store().usage()[Pool::Full as usize].entries > 0);
    ui.request::<p::AuthLogout>(Some(&me), Empty {}).await;
    until_stored("the account's media to be gone", || {
        service.store().usage().iter().all(|pool| pool.entries == 0)
    })
    .await;
}

/// As the desktop app without a store key has it: the same fetches, an
/// encrypted picture kept as the homeserver sent it, the thumbnail made of it
/// kept encrypted too, and nothing fetched while the computer says to hold.
/// With `DIRAC_THUMBNAIL_WORKER` set, the thumbnail is made by that program.
#[tokio::test(flavor = "multi_thread")]
async fn without_a_store_key_only_ciphertext_of_encrypted_rooms_is_kept() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(
        accounts.len() >= PREFETCH_ACCOUNTS.end,
        "this test needs accounts {PREFETCH_ACCOUNTS:?}"
    );
    let sender_dir = data_dir("prefetch-unkeyed-sender");
    let (sender_backend, sender_host) = start_with_host(&sender_dir).await;
    let mut sender_ui = Ui::connect(&sender_backend);
    let sender = login(
        &mut sender_ui,
        &homeserver,
        &accounts[PREFETCH_ACCOUNTS.start + 2],
    )
    .await;
    let dir = data_dir("prefetch-unkeyed");
    let host = Arc::new(DirHost::new(&dir, "Dirac test"));
    host.open_prefetch().expect("the pre-fetch opens");
    let service = host.prefetch().expect("the host pre-fetches");
    let worker_dir = data_dir("prefetch-unkeyed-worker");
    let mut thumbnail = png(40, 30, 9);
    std::fs::write(worker_dir.join("thumb.png"), &thumbnail).unwrap();
    let real_worker = std::env::var_os("DIRAC_THUMBNAIL_WORKER");
    match &real_worker {
        Some(program) => service.set_thumbnail_worker(program, [worker::WORKER]),
        None => stand_in_worker(&service, &worker_dir),
    }
    service
        .set_settings(Settings {
            enabled: true,
            ..Settings::default()
        })
        .unwrap();
    let backend = Backend::start(host.clone()).await.expect("backend starts");
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &homeserver, &accounts[PREFETCH_ACCOUNTS.start + 4]).await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    let room_id = joined_from_invitation(
        &mut sender_ui,
        &mut ui,
        (&sender, &me),
        rooms,
        json!({
            "name": "Vault",
            "initial_state": [{
                "type": "m.room.encryption", "state_key": "",
                "content": { "algorithm": "m.megolm.v1.aes-sha2" },
            }],
        }),
    )
    .await;
    let timeline = sender_ui
        .subscribe::<p::Timeline>(Some(&sender), live_timeline(&room_id))
        .await;
    let to = (sender.as_str(), room_id.as_str());
    // As large as a picture a thumbnail is made of.
    let picture = png(1000, 800, 9);
    let (file, item_id) = send_secret(
        &mut sender_ui,
        &sender_host,
        to,
        timeline,
        "unkeyed",
        picture.clone(),
    )
    .await;
    let url = file["url"].as_str().unwrap().to_owned();
    until_stored("the encrypted picture", || {
        stored(&service, &me, &url, &Format::File)
    })
    .await;
    let opened = backend
        .media_content(&me, &asked(&file, MediaFormat::File))
        .await
        .unwrap();
    assert!(opened == picture, "the picture, decrypted for the page");
    // A thumbnail is made of it, once, and read back as it was made.
    if real_worker.is_some() {
        thumbnail = backend
            .media_content(&me, &asked(&file, timeline_thumbnail()))
            .await
            .unwrap();
        assert_eq!(worker::dimensions(&thumbnail), Ok((600, 480)));
    }
    for _ in 0..2 {
        let opened = backend
            .media_content(&me, &asked(&file, timeline_thumbnail()))
            .await
            .unwrap();
        assert!(opened == thumbnail, "the thumbnail made of it");
    }
    assert_eq!(made_here(&service), 1);
    assert_eq!(runs(&worker_dir), usize::from(real_worker.is_none()));
    let files = dir.join("media-prefetch").join("files");
    let on_disk = || {
        std::fs::read_dir(&files)
            .unwrap()
            .map(|entry| std::fs::read(entry.unwrap().path()).unwrap())
            .collect::<Vec<_>>()
    };
    // Told by its size: the account may be in other tests' rooms too.
    let kept: Vec<_> = on_disk()
        .into_iter()
        .filter(|file| file.len() == picture.len())
        .collect();
    assert_eq!(kept.len(), 1);
    // The picture's pixels repeat every 256 columns: any stretch of it in
    // the clear would hold this row's start.
    let row = &picture[100..400];
    assert!(
        !kept[0].windows(64).any(|w| w == &row[..64]),
        "the picture is on disk in the clear"
    );
    // Beyond the 16 bytes that every PNG starts with, as those of the other
    // tests' rooms do too.
    assert!(
        on_disk()
            .iter()
            .all(|file| !file.windows(64).any(|w| w == &thumbnail[..64])),
        "a thumbnail made of it is on disk in the clear"
    );
    // Nor is the key to it, in the bookkeeping.
    let key = file["key"]["k"].as_str().unwrap().as_bytes();
    for entry in std::fs::read_dir(dir.join("media-prefetch")).unwrap() {
        let path = entry.unwrap().path();
        if path.is_file() {
            let bytes = std::fs::read(&path).unwrap();
            assert!(
                !bytes.windows(key.len()).any(|w| w == key),
                "{} holds the picture's key",
                path.display()
            );
        }
    }

    // Held back, what arrives waits, and comes once it is let go.
    service.set_hold(Some(dirac_core::prefetch::service::Hold::Metered));
    let (held, _) = send_secret(
        &mut sender_ui,
        &sender_host,
        to,
        timeline,
        "held",
        png(80, 60, 3),
    )
    .await;
    let held = held["url"].as_str().unwrap().to_owned();
    tokio::time::sleep(Duration::from_secs(5)).await;
    assert!(
        !stored(&service, &me, &held, &Format::File),
        "nothing is fetched while the connection is metered"
    );
    service.set_hold(None);
    until_stored("the picture that waited", || {
        stored(&service, &me, &held, &Format::File)
    })
    .await;

    // Deleted with its message.
    sender_ui
        .request::<p::TimelineRedact>(
            Some(&sender),
            RedactParams {
                room_id: room_id.clone(),
                focus: Focus::Live,
                show_hidden: false,
                item_id,
                reason: None,
            },
        )
        .await;
    until_stored("the redacted picture to be gone", || {
        !stored(&service, &me, &url, &Format::File)
    })
    .await;
    assert!(
        on_disk().iter().all(|file| file.len() != picture.len()),
        "its file went too"
    );
    ui.request::<p::AuthLogout>(Some(&me), Empty {}).await;
    until_stored("the account's media to be gone", || on_disk().is_empty()).await;
}

/// A homeserver that answers the pre-fetch's media requests with 429 and a
/// stated wait: nothing is asked of it before that wait is over, and the
/// pictures come once it answers.
#[tokio::test(flavor = "multi_thread")]
async fn a_homeserver_that_asks_to_wait_is_given_the_time() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(
        accounts.len() >= PREFETCH_ACCOUNTS.end,
        "this test needs accounts {PREFETCH_ACCOUNTS:?}"
    );
    let refusing = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let rule_refusing = refusing.clone();
    let proxy = Proxy::start(&homeserver, move |seen| {
        if seen.path.contains("/media/")
            && seen.method == "GET"
            && rule_refusing.load(std::sync::atomic::Ordering::SeqCst)
        {
            return Verdict::AnswerWith(
                429,
                vec![("Retry-After", "4".to_owned())],
                json!({ "errcode": "M_LIMIT_EXCEEDED", "error": "slow down" }),
            );
        }
        Verdict::Forward
    })
    .await;
    let sender_dir = data_dir("prefetch-429-sender");
    let (sender_backend, sender_host) = start_with_host(&sender_dir).await;
    let mut sender_ui = Ui::connect(&sender_backend);
    let sender = login(
        &mut sender_ui,
        &homeserver,
        &accounts[PREFETCH_ACCOUNTS.start + 3],
    )
    .await;
    let dir = data_dir("prefetch-429");
    let (backend, _host, service) = start_prefetching(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &proxy.url, &accounts[PREFETCH_ACCOUNTS.start + 2]).await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    let room_id = joined_from_invitation(
        &mut sender_ui,
        &mut ui,
        (&sender, &me),
        rooms,
        json!({ "name": "Busy" }),
    )
    .await;
    let mut urls = Vec::new();
    for n in 0..3u8 {
        let url = upload(
            &mut sender_ui,
            &sender_host,
            &sender,
            &format!("b{n}"),
            png(40, 30, n),
        )
        .await;
        sender_ui
            .request::<p::TimelineSend>(
                Some(&sender),
                send(
                    &room_id,
                    json!({ "msgtype": "m.image", "body": format!("b{n}.png"), "url": url }),
                ),
            )
            .await;
        urls.push(url);
    }
    // The first refusal, then the stated wait with nothing asked.
    let started = Instant::now();
    while proxy.count("/media/") == 0 {
        assert!(started.elapsed() < PATIENCE, "the pre-fetch never asked");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    tokio::time::sleep(Duration::from_secs(3)).await;
    let times = proxy.times("/media/");
    let first = times[0];
    let early = times
        .iter()
        .filter(|at| {
            at.duration_since(first) > Duration::from_millis(500)
                && at.duration_since(first) < Duration::from_millis(3500)
        })
        .count();
    assert_eq!(early, 0, "asked again within the stated wait: {times:?}");
    refusing.store(false, std::sync::atomic::Ordering::SeqCst);
    for url in &urls {
        until_stored("a picture after the wait", || {
            stored(&service, &me, url, &Format::File)
        })
        .await;
    }
    // Answered from the store: the homeserver is not asked.
    refusing.store(true, std::sync::atomic::Ordering::SeqCst);
    let asked = proxy.count("/media/");
    let served = backend
        .media_content(
            &me,
            &MediaRequestParameters {
                source: MediaSource::Plain(urls[0].as_str().into()),
                format: MediaFormat::File,
            },
        )
        .await
        .expect("served from the pre-fetch");
    assert_eq!(served, png(40, 30, 0));
    assert_eq!(proxy.count("/media/"), asked, "the homeserver was asked");
    let after = proxy.times("/media/");
    let second = after
        .iter()
        .find(|at| at.duration_since(first) > Duration::from_millis(500))
        .expect("asked again");
    assert!(
        second.duration_since(first) >= Duration::from_millis(3900),
        "the wait of 4 s was kept: {:?}",
        second.duration_since(first)
    );
    drop(backend);
}

/// A homeserver that drops every connection: the pre-fetch backs off
/// (doubling from 2 s, one burst counting once) instead of asking again
/// and again, and fetches at full speed once it is back.
#[tokio::test(flavor = "multi_thread")]
async fn a_homeserver_that_does_not_answer_is_not_pressed() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(
        accounts.len() >= PREFETCH_ACCOUNTS.end,
        "this test needs accounts {PREFETCH_ACCOUNTS:?}"
    );
    let silent = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let rule_silent = silent.clone();
    let proxy = Proxy::start(&homeserver, move |seen| {
        if seen.path.contains("/media/") && rule_silent.load(std::sync::atomic::Ordering::SeqCst) {
            return Verdict::Drop;
        }
        Verdict::Forward
    })
    .await;
    let sender_dir = data_dir("prefetch-silent-sender");
    let (sender_backend, sender_host) = start_with_host(&sender_dir).await;
    let mut sender_ui = Ui::connect(&sender_backend);
    let sender = login(
        &mut sender_ui,
        &homeserver,
        &accounts[PREFETCH_ACCOUNTS.start + 3],
    )
    .await;
    let dir = data_dir("prefetch-silent");
    let (backend, _host, service) = start_prefetching(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &proxy.url, &accounts[PREFETCH_ACCOUNTS.start + 4]).await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    let room_id = joined_from_invitation(
        &mut sender_ui,
        &mut ui,
        (&sender, &me),
        rooms,
        json!({ "name": "Quiet" }),
    )
    .await;
    silent.store(true, std::sync::atomic::Ordering::SeqCst);
    let mut urls = Vec::new();
    for n in 0..8u8 {
        let url = upload(
            &mut sender_ui,
            &sender_host,
            &sender,
            &format!("s{n}"),
            png(40, 30, n),
        )
        .await;
        sender_ui
            .request::<p::TimelineSend>(
                Some(&sender),
                send(
                    &room_id,
                    json!({ "msgtype": "m.image", "body": format!("s{n}.png"), "url": url }),
                ),
            )
            .await;
        urls.push(url);
    }
    let started = Instant::now();
    while proxy.count("/media/") == 0 {
        assert!(started.elapsed() < PATIENCE, "the pre-fetch never asked");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    tokio::time::sleep(Duration::from_secs(20)).await;
    // 16 fetches waiting (a thumbnail and the file of each), at most 8 at
    // once; with resends of a dropped connection each fetch is asked up to
    // a few times. Pauses of 2, 4, 8 s leave room for at most four bursts in
    // 20 s; without them it would be hundreds.
    let asked = proxy.count("/media/");
    eprintln!("asked {asked} times in 20 s of dropped connections");
    assert!(
        asked <= 4 * 8 * 4,
        "pressed a homeserver that does not answer: {asked}"
    );
    silent.store(false, std::sync::atomic::Ordering::SeqCst);
    // Items tried three times are dropped (they load on demand); a picture
    // posted now comes at once.
    let url = upload(
        &mut sender_ui,
        &sender_host,
        &sender,
        "back",
        png(40, 30, 99),
    )
    .await;
    sender_ui
        .request::<p::TimelineSend>(
            Some(&sender),
            send(
                &room_id,
                json!({ "msgtype": "m.image", "body": "back.png", "url": url }),
            ),
        )
        .await;
    until_stored("a picture once the homeserver is back", || {
        stored(&service, &me, &url, &Format::File)
    })
    .await;
    drop(backend);
}

/// A stand-in thumbnail worker in `dir`: it notes each run in `runs`,
/// refuses the picture while `refuse` exists, takes its time while `slow`
/// exists, and otherwise answers `thumb.png`.
fn stand_in_worker(service: &Service, dir: &std::path::Path) {
    let d = dir.display();
    let script = format!(
        "echo run >> '{d}/runs'; /bin/cat > /dev/null; \
         if [ -e '{d}/refuse' ]; then exit 3; fi; \
         if [ -e '{d}/slow' ]; then /bin/sleep 6; fi; \
         printf 'image/png\\n'; /bin/cat '{d}/thumb.png'"
    );
    service.set_thumbnail_worker("/bin/sh", ["-c".to_owned(), script]);
}

fn runs(dir: &std::path::Path) -> usize {
    std::fs::read_to_string(dir.join("runs"))
        .map(|runs| runs.lines().count())
        .unwrap_or(0)
}

fn made_here(service: &Service) -> u64 {
    service.store().usage()[Pool::Generated as usize].entries
}

/// Sends `bytes` as an encrypted picture without a thumbnail; its `file`
/// and timeline item.
async fn send_secret(
    ui: &mut Ui,
    host: &DirHost,
    (account, room_id): (&str, &str),
    timeline: u32,
    name: &str,
    bytes: Vec<u8>,
) -> (Value, String) {
    host.put_file(name, bytes);
    ui.request::<p::TimelineSendAttachment>(
        Some(account),
        SendAttachmentParams {
            room_id: room_id.to_owned(),
            focus: Focus::Live,
            show_hidden: false,
            file: FileRef {
                id: name.to_owned(),
            },
            filename: format!("{name}.png"),
            mime_type: "image/png".to_owned(),
            content: json!({ "info": { "w": 400, "h": 300 } }),
            thumbnail: None,
            reply_to: None,
            txn_id: None,
            direct: None,
        },
    )
    .await;
    let body = format!("{name}.png");
    ui.wait(timeline, "the encrypted picture sent", |r| {
        let item = r.list.iter().find(|item| {
            item["body"]["content"]["body"] == body.as_str() && item["eventId"].is_string()
        })?;
        Some((
            item["body"]["content"]["file"].clone(),
            item["id"].as_str()?.to_owned(),
        ))
    })
    .await
}

fn asked(file: &Value, format: MediaFormat) -> MediaRequestParameters {
    MediaRequestParameters {
        source: MediaSource::Encrypted(Box::new(serde_json::from_value(file.clone()).unwrap())),
        format,
    }
}

fn timeline_thumbnail() -> MediaFormat {
    MediaFormat::Thumbnail(matrix_sdk::media::MediaThumbnailSettings::new(
        600u32.into(),
        800u32.into(),
    ))
}

/// Thumbnails made here of encrypted pictures sent without one: made of
/// the file kept, on the page's request, once; a picture of which none can
/// be made is remembered so, and shown whole; a thumbnail goes with its
/// event, also one being made when the event is deleted.
#[tokio::test(flavor = "multi_thread")]
async fn thumbnails_are_made_here_of_encrypted_pictures_once() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(
        accounts.len() >= PREFETCH_ACCOUNTS.end,
        "this test needs accounts {PREFETCH_ACCOUNTS:?}"
    );
    // Accounts the other pre-fetch tests only send from: what an account
    // sends is never pre-fetched for it, so they do not meet.
    let sender_dir = data_dir("made-sender");
    let (sender_backend, sender_host) = start_with_host(&sender_dir).await;
    let mut sender_ui = Ui::connect(&sender_backend);
    let sender = login(
        &mut sender_ui,
        &homeserver,
        &accounts[PREFETCH_ACCOUNTS.start + 3],
    )
    .await;
    let dir = data_dir("made");
    let (backend, host, service) = start_prefetching(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &homeserver, &accounts[PREFETCH_ACCOUNTS.start + 1]).await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    let worker_dir = data_dir("made-worker");
    let thumbnail = png(40, 30, 9);
    std::fs::write(worker_dir.join("thumb.png"), &thumbnail).unwrap();

    let room = joined_from_invitation(
        &mut sender_ui,
        &mut ui,
        (&sender, &me),
        rooms,
        json!({
            "name": "Darkroom",
            "initial_state": [{
                "type": "m.room.encryption", "state_key": "",
                "content": { "algorithm": "m.megolm.v1.aes-sha2" },
            }],
        }),
    )
    .await;
    let timeline = sender_ui
        .subscribe::<p::Timeline>(Some(&sender), live_timeline(&room))
        .await;
    // The room's key reaches the account before the pictures do, so that
    // each is fetched as it arrives and the counts below are its own.
    let my_timeline = ui
        .subscribe::<p::Timeline>(Some(&me), live_timeline(&room))
        .await;
    sender_ui
        .request::<p::TimelineSend>(
            Some(&sender),
            send(&room, json!({ "msgtype": "m.text", "body": "developing" })),
        )
        .await;
    ui.wait(my_timeline, "the first message, read", |r| {
        r.list
            .iter()
            .any(|item| item["body"]["content"]["body"] == "developing")
            .then_some(())
    })
    .await;
    // Uncompressed, 360 KB: more than is shown as it is.
    let first = png(400, 300, 11);

    // Pre-fetched while the host had no worker: only the file is kept.
    let (file, first_item) = send_secret(
        &mut sender_ui,
        &sender_host,
        (&sender, &room),
        timeline,
        "first",
        first.clone(),
    )
    .await;
    let url = file["url"].as_str().unwrap().to_owned();
    until_stored("the first picture", || {
        stored(&service, &me, &url, &Format::File)
    })
    .await;
    assert_eq!(made_here(&service), 0);

    // Asked for by the page, one is made of the file kept, and kept.
    stand_in_worker(&service, &worker_dir);
    let answer = backend
        .media_content(&me, &asked(&file, timeline_thumbnail()))
        .await
        .unwrap();
    assert_eq!(answer, thumbnail, "made of the file kept");
    assert_eq!(runs(&worker_dir), 1);
    assert_eq!(made_here(&service), 1);
    let again = backend
        .media_content(&me, &asked(&file, timeline_thumbnail()))
        .await
        .unwrap();
    assert_eq!(again, thumbnail);
    assert_eq!(runs(&worker_dir), 1, "made once");
    // The file itself is the file.
    let whole = backend
        .media_content(&me, &asked(&file, MediaFormat::File))
        .await
        .unwrap();
    assert_eq!(whole, first);

    // A picture of which none can be made: tried once, when it is
    // pre-fetched, and shown whole whenever it is asked for.
    std::fs::write(worker_dir.join("refuse"), b"").unwrap();
    let second = png(400, 300, 12);
    let (refused, _) = send_secret(
        &mut sender_ui,
        &sender_host,
        (&sender, &room),
        timeline,
        "second",
        second.clone(),
    )
    .await;
    until_stored("the refusal of the second picture", || {
        made_here(&service) == 2
    })
    .await;
    assert_eq!(runs(&worker_dir), 2);
    std::fs::remove_file(worker_dir.join("refuse")).unwrap();
    for _ in 0..3 {
        let answer = backend
            .media_content(&me, &asked(&refused, timeline_thumbnail()))
            .await
            .unwrap();
        assert_eq!(answer, second, "the picture itself");
    }
    assert_eq!(runs(&worker_dir), 2, "not tried again");

    // Deleted while its thumbnail is being made: nothing is kept of it.
    std::fs::write(worker_dir.join("slow"), b"").unwrap();
    let (slow, slow_item) = send_secret(
        &mut sender_ui,
        &sender_host,
        (&sender, &room),
        timeline,
        "third",
        png(400, 300, 13),
    )
    .await;
    let slow_url = slow["url"].as_str().unwrap().to_owned();
    until_stored("the third picture's worker to start", || {
        runs(&worker_dir) == 3
    })
    .await;
    sender_ui
        .request::<p::TimelineRedact>(
            Some(&sender),
            RedactParams {
                room_id: room.clone(),
                focus: Focus::Live,
                show_hidden: false,
                item_id: slow_item,
                reason: None,
            },
        )
        .await;
    until_stored("the third picture to be gone", || {
        !stored(&service, &me, &slow_url, &Format::File)
    })
    .await;
    // The worker answers after the deletion.
    tokio::time::sleep(Duration::from_secs(8)).await;
    assert_eq!(
        made_here(&service),
        2,
        "nothing kept of the deleted picture"
    );

    // A thumbnail made here goes with its event.
    sender_ui
        .request::<p::TimelineRedact>(
            Some(&sender),
            RedactParams {
                room_id: room.clone(),
                focus: Focus::Live,
                show_hidden: false,
                item_id: first_item,
                reason: None,
            },
        )
        .await;
    until_stored("the first picture's thumbnail to be gone", || {
        made_here(&service) == 1 && !stored(&service, &me, &url, &Format::File)
    })
    .await;

    // A clear of the account's cache empties what the pre-fetch keeps for
    // it: the files, the thumbnails made here and the marks of pictures none
    // could be made of. Its settings and the rooms' choices stay.
    std::fs::remove_file(worker_dir.join("slow")).unwrap();
    let (fourth, _) = send_secret(
        &mut sender_ui,
        &sender_host,
        (&sender, &room),
        timeline,
        "fourth",
        png(400, 300, 14),
    )
    .await;
    let fourth_url = fourth["url"].as_str().unwrap().to_owned();
    until_stored("the fourth picture and its thumbnail", || {
        stored(&service, &me, &fourth_url, &Format::File) && made_here(&service) == 2
    })
    .await;
    let refused_url = refused["url"].as_str().unwrap().to_owned();
    assert!(stored(&service, &me, &refused_url, &Format::File));
    // Switched off, so that the sync after the clear, which hears the
    // room's latest messages again, fetches nothing of them anew; switching
    // off and a room's choice of Always delete nothing themselves.
    service
        .set_room_prefetch(
            &me,
            &room,
            dirac_core::protocol::prefetch::RoomPrefetch::Always,
        )
        .unwrap();
    service
        .set_settings(Settings {
            enabled: false,
            ..service.settings()
        })
        .unwrap();
    assert!(stored(&service, &me, &fourth_url, &Format::File));
    assert_eq!(made_here(&service), 2);
    let settings = format!("{:?}", service.settings());
    // The copies a host keeps in memory go too (`Host::media_cleared`).
    let told = Arc::new(std::sync::Mutex::new(Vec::new()));
    host.on_media_cleared({
        let told = told.clone();
        move |account| {
            told.lock().unwrap().push(account.to_owned());
            true
        }
    });
    ui.request::<p::AccountClearCache>(Some(&me), Empty {})
        .await;
    assert_eq!(*told.lock().unwrap(), std::slice::from_ref(&me));
    let usage = service.store().usage();
    assert!(
        usage
            .iter()
            .all(|pool| pool.entries == 0 && pool.bytes == 0),
        "kept after the clear: {usage:?}"
    );
    assert!(!stored(&service, &me, &fourth_url, &Format::File));
    assert!(!stored(&service, &me, &refused_url, &Format::File));
    assert_eq!(format!("{:?}", service.settings()), settings);
    assert_eq!(
        service.room_prefetch(&me, &room),
        dirac_core::protocol::prefetch::RoomPrefetch::Always
    );
}

/// Sends an event as `writer`, past any backend.
async fn put_event(writer: &OtherClient, room_id: &str, kind: &str, txn: &str, content: Value) {
    json_of(
        writer
            .http
            .put(format!(
                "{}/_matrix/client/v3/rooms/{room_id}/send/{kind}/{txn}",
                writer.homeserver
            ))
            .bearer_auth(&writer.token)
            .header("Content-Type", "application/json")
            .body(content.to_string())
            .send()
            .await
            .expect("the writer can send"),
    )
    .await;
}

/// Pictures posted while Dirac was closed, each followed by more messages
/// than a sync brings back, are pre-fetched once what the sync left out is
/// read: in an encrypted room, which nothing opens, by the search index; in
/// a plain one by its timeline, as it is opened.
#[tokio::test(flavor = "multi_thread")]
async fn pictures_a_sync_left_out_are_prefetched() {
    const AFTER: usize = 60;
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(
        accounts.len() >= PREFETCH_ACCOUNTS.end,
        "this test needs accounts {PREFETCH_ACCOUNTS:?}"
    );
    let sender_dir = data_dir("left-out-sender");
    let (sender_backend, sender_host) = start_with_host(&sender_dir).await;
    let mut sender_ui = Ui::connect(&sender_backend);
    // The other way round from the tests that count what is fetched for the
    // accounts they read as.
    let sender_account = &accounts[PREFETCH_ACCOUNTS.start];
    let sender = login(&mut sender_ui, &homeserver, sender_account).await;
    let writer = OtherClient::login(&homeserver, sender_account).await;
    let dir = data_dir("left-out");
    let (backend, host, service) = start_prefetching(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &homeserver, &accounts[PREFETCH_ACCOUNTS.start + 3]).await;
    stored_index_choice(&mut ui, &me, true).await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    let secret = joined_from_invitation(
        &mut sender_ui,
        &mut ui,
        (&sender, &me),
        rooms,
        json!({
            "name": "Left out, encrypted",
            "initial_state": [{
                "type": "m.room.encryption", "state_key": "",
                "content": { "algorithm": "m.megolm.v1.aes-sha2" },
            }],
        }),
    )
    .await;
    let plain = joined_from_invitation(
        &mut sender_ui,
        &mut ui,
        (&sender, &me),
        rooms,
        json!({ "name": "Left out, plain" }),
    )
    .await;

    // A picture of each room that comes with a sync: the rooms are known
    // here, and the key of the encrypted one.
    let secret_timeline = sender_ui
        .subscribe::<p::Timeline>(Some(&sender), live_timeline(&secret))
        .await;
    let (before, _) = send_secret(
        &mut sender_ui,
        &sender_host,
        (&sender, &secret),
        secret_timeline,
        "before",
        png(64, 48, 21),
    )
    .await;
    let before_plain = upload(&mut sender_ui, &sender_host, &sender, "bp", png(64, 48, 22)).await;
    put_event(
        &writer,
        &plain,
        "m.room.message",
        "left-out-before",
        json!({ "msgtype": "m.image", "body": "bp.png", "url": before_plain }),
    )
    .await;
    let url = |file: &Value| file["url"].as_str().unwrap().to_owned();
    until_stored("the plain picture before", || {
        stored(&service, &me, &before_plain, &Format::File)
    })
    .await;
    until_stored("the encrypted picture before", || {
        stored(&service, &me, &url(&before), &Format::File)
    })
    .await;
    // The index knows the encrypted room up to here.
    indexed_bodies(&mut ui, &me, &secret, "before.png").await;

    drop(ui);
    backend.shutdown().await;
    drop(backend);
    let (missed, _) = send_secret(
        &mut sender_ui,
        &sender_host,
        (&sender, &secret),
        secret_timeline,
        "missed",
        png(64, 48, 23),
    )
    .await;
    let missed_plain = upload(&mut sender_ui, &sender_host, &sender, "mp", png(64, 48, 24)).await;
    put_event(
        &writer,
        &plain,
        "m.room.message",
        "left-out-missed",
        json!({ "msgtype": "m.image", "body": "mp.png", "url": missed_plain }),
    )
    .await;
    for n in 0..AFTER {
        let text = json!({ "msgtype": "m.text", "body": format!("after {n}") });
        sender_ui
            .request::<p::TimelineSend>(Some(&sender), send(&secret, text.clone()))
            .await;
        put_event(
            &writer,
            &plain,
            "m.room.message",
            &format!("left-out-{n}"),
            text,
        )
        .await;
    }
    let last = format!("after {}", AFTER - 1);
    sender_ui
        .wait(secret_timeline, "the last message sent", |r| {
            r.list
                .iter()
                .any(|item| {
                    item["body"]["content"]["body"] == last.as_str() && item["eventId"].is_string()
                })
                .then_some(())
        })
        .await;

    let backend = Backend::start(host.clone()).await.expect("backend starts");
    let mut ui = Ui::connect(&backend);
    let accounts_sub = ui.subscribe::<p::Accounts>(None, Empty {}).await;
    ui.wait(accounts_sub, "the account restored", |r| {
        r.keyed
            .values()
            .any(|account| account["phase"] == "ready")
            .then_some(())
    })
    .await;
    until_stored(
        "the picture the sync left out of the encrypted room",
        || stored(&service, &me, &url(&missed), &Format::File),
    )
    .await;
    let timeline = ui
        .subscribe::<p::Timeline>(Some(&me), live_timeline(&plain))
        .await;
    ui.wait(timeline, "the plain room's newest message", |r| {
        r.list
            .iter()
            .any(|item| item["body"]["content"]["body"] == last.as_str())
            .then_some(())
    })
    .await;
    let deadline = Instant::now() + PATIENCE;
    while !stored(&service, &me, &missed_plain, &Format::File) {
        assert!(
            Instant::now() < deadline,
            "the picture the sync left out of the plain room: not pre-fetched in time"
        );
        // Read back to it, as the user would.
        ui.request::<p::TimelinePaginate>(
            Some(&me),
            PaginateParams {
                room_id: plain.clone(),
                focus: Focus::Live,
                show_hidden: false,
                dir: dirac_protocol::timeline::Direction::Back,
                count: 50,
            },
        )
        .await;
        ui.pump(Duration::from_millis(250)).await;
    }
    drop(ui);
    backend.shutdown().await;
}

/// A picture waiting for its room's key does not keep Clear Cache from
/// clearing: the clear stops the pre-fetch, and the wait with it.
#[tokio::test(flavor = "multi_thread")]
async fn clear_cache_does_not_wait_for_a_key_the_prefetch_waits_for() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(
        accounts.len() >= PREFETCH_ACCOUNTS.end,
        "this test needs accounts {PREFETCH_ACCOUNTS:?}"
    );
    let sender_dir = data_dir("no-key-sender");
    let sender_backend = start(&sender_dir).await;
    let mut sender_ui = Ui::connect(&sender_backend);
    let sender_account = &accounts[PREFETCH_ACCOUNTS.start + 3];
    let sender = login(&mut sender_ui, &homeserver, sender_account).await;
    let writer = OtherClient::login(&homeserver, sender_account).await;
    let dir = data_dir("no-key");
    let (backend, _host, _service) = start_prefetching(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &homeserver, &accounts[PREFETCH_ACCOUNTS.start + 1]).await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    let room = joined_from_invitation(
        &mut sender_ui,
        &mut ui,
        (&sender, &me),
        rooms,
        json!({
            "name": "No key",
            "initial_state": [{
                "type": "m.room.encryption", "state_key": "",
                "content": { "algorithm": "m.megolm.v1.aes-sha2" },
            }],
        }),
    )
    .await;
    let timeline = ui
        .subscribe::<p::Timeline>(Some(&me), live_timeline(&room))
        .await;
    // Of a session no one has: its key never comes.
    put_event(
        &writer,
        &room,
        "m.room.encrypted",
        "no-key",
        json!({
            "algorithm": "m.megolm.v1.aes-sha2",
            "ciphertext": "AwgAEhA",
            "session_id": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
            "sender_key": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
            "device_id": "NOKEY",
        }),
    )
    .await;
    ui.wait(timeline, "the message that cannot be read", |r| {
        r.list
            .iter()
            .any(|item| item["body"]["t"] == "utd")
            .then_some(())
    })
    .await;
    // The pre-fetch has it by now, too.
    tokio::time::sleep(Duration::from_secs(1)).await;
    ui.request::<p::AccountClearCache>(Some(&me), Empty {})
        .await;
    drop(ui);
    backend.shutdown().await;
}

/// What the pre-fetch takes of pictures sent without a thumbnail, as a
/// table: for each whether the homeserver's thumbnail and the file were
/// stored within `within`, and how long after it was sent. Answers how many
/// files were stored.
async fn measured(
    service: &Service,
    me: &str,
    what: &str,
    sent: &[(String, Instant)],
    within: Duration,
) -> usize {
    let deadline = Instant::now() + within;
    let mut found: Vec<(Option<Duration>, Option<Duration>)> = vec![(None, None); sent.len()];
    while Instant::now() < deadline {
        for (n, (url, at)) in sent.iter().enumerate() {
            if found[n].0.is_none() && stored(service, me, url, &TIMELINE) {
                found[n].0 = Some(at.elapsed());
            }
            if found[n].1.is_none() && stored(service, me, url, &Format::File) {
                found[n].1 = Some(at.elapsed());
            }
        }
        if found
            .iter()
            .all(|(thumb, file)| thumb.is_some() && file.is_some())
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    eprintln!("MEASURE {what}");
    for (n, (thumb, file)) in found.iter().enumerate() {
        eprintln!("MEASURE   picture {n}: thumbnail {thumb:?}, file {file:?}");
    }
    found.iter().filter(|(_, file)| file.is_some()).count()
}

/// The page's media requests must not hold the pre-fetch still: an avatar
/// whose homeserver never answers is asked again and again while pictures
/// arrive, and their thumbnails come all the same, their files once the
/// avatar has waited a short while. Also measures (without judging) what a
/// sync's timeline of one event leaves out: a picture with text right
/// behind it, and a burst of pictures.
#[tokio::test(flavor = "multi_thread")]
async fn the_pages_slow_requests_do_not_hold_the_prefetch() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(
        accounts.len() >= PREFETCH_ACCOUNTS.end,
        "this test needs accounts {PREFETCH_ACCOUNTS:?}"
    );
    let proxy = Proxy::start(&homeserver, move |seen| {
        if seen.path.contains("never-answers") {
            return Verdict::Hang;
        }
        Verdict::Forward
    })
    .await;
    let sender_dir = data_dir("prefetch-page-sender");
    let (sender_backend, sender_host) = start_with_host(&sender_dir).await;
    let mut sender_ui = Ui::connect(&sender_backend);
    let sender = login(
        &mut sender_ui,
        &homeserver,
        &accounts[PREFETCH_ACCOUNTS.start + 1],
    )
    .await;
    let dir = data_dir("prefetch-page");
    let (backend, _host, service) = start_prefetching(&dir).await;
    let backend = Arc::new(backend);
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &proxy.url, &accounts[PREFETCH_ACCOUNTS.start + 2]).await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    let room_id = joined_from_invitation(
        &mut sender_ui,
        &mut ui,
        (&sender, &me),
        rooms,
        json!({ "name": "Busy" }),
    )
    .await;
    let server = me.split_once(':').unwrap().1.to_owned();

    // Phase B, first: nothing of the page waits. Text right behind a
    // picture, and a burst of four pictures.
    let mut close = Vec::new();
    for n in 0..4u8 {
        let url = upload(
            &mut sender_ui,
            &sender_host,
            &sender,
            &format!("b{n}"),
            png(320, 240, 50 + n),
        )
        .await;
        sender_ui
            .request::<p::TimelineSend>(
                Some(&sender),
                send(
                    &room_id,
                    json!({ "msgtype": "m.image", "body": format!("b{n}.png"), "url": url }),
                ),
            )
            .await;
        sender_ui
            .request::<p::TimelineSend>(
                Some(&sender),
                send(
                    &room_id,
                    json!({ "msgtype": "m.text", "body": "look at this" }),
                ),
            )
            .await;
        close.push((url, Instant::now()));
        tokio::time::sleep(Duration::from_secs(3)).await;
    }
    let close_files = measured(
        &service,
        &me,
        "B1: text right behind",
        &close,
        Duration::from_secs(15),
    )
    .await;
    let mut burst_urls = Vec::new();
    for n in 0..4u8 {
        burst_urls.push(
            upload(
                &mut sender_ui,
                &sender_host,
                &sender,
                &format!("c{n}"),
                png(320, 240, 70 + n),
            )
            .await,
        );
    }
    let mut burst = Vec::new();
    for (n, url) in burst_urls.into_iter().enumerate() {
        sender_ui
            .request::<p::TimelineSend>(
                Some(&sender),
                send(
                    &room_id,
                    json!({ "msgtype": "m.image", "body": format!("c{n}.png"), "url": url }),
                ),
            )
            .await;
        burst.push((url, Instant::now()));
    }
    let burst_files = measured(
        &service,
        &me,
        "B2: burst of four",
        &burst,
        Duration::from_secs(15),
    )
    .await;
    eprintln!("MEASURE B: text behind {close_files} of 4, burst {burst_files} of 4 (not judged)");
    // Phase A: the room list shows an avatar from a homeserver that never
    // answers, asked again every second, so one such request is always open.
    let first_took = Arc::new(std::sync::Mutex::new(None));
    let first_began = Instant::now();
    let asking = {
        let (backend, me, server) = (backend.clone(), me.clone(), server.clone());
        let first_took = first_took.clone();
        tokio::spawn(async move {
            for n in 0..600u32 {
                let (backend, me) = (backend.clone(), me.clone());
                let avatar = MediaRequestParameters {
                    source: MediaSource::Plain(
                        format!("mxc://{server}/never-answers-{n}").as_str().into(),
                    ),
                    format: MediaFormat::Thumbnail(matrix_sdk::media::MediaThumbnailSettings::new(
                        96u32.into(),
                        96u32.into(),
                    )),
                };
                let first_took = (n == 0).then(|| first_took.clone());
                tokio::spawn(async move {
                    let began = Instant::now();
                    let _ = backend.media_content(&me, &avatar).await;
                    if let Some(first_took) = first_took {
                        *first_took.lock().unwrap() = Some(began.elapsed());
                    }
                });
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
        })
    };
    tokio::time::sleep(Duration::from_secs(2)).await;
    let mut sent = Vec::new();
    for n in 0..6u8 {
        let url = upload(
            &mut sender_ui,
            &sender_host,
            &sender,
            &format!("a{n}"),
            png(320, 240, n),
        )
        .await;
        sender_ui
            .request::<p::TimelineSend>(
                Some(&sender),
                send(
                    &room_id,
                    json!({ "msgtype": "m.image", "body": format!("a{n}.png"), "url": url,
                            "info": { "mimetype": "image/png", "w": 320, "h": 240 } }),
                ),
            )
            .await;
        sent.push((url, Instant::now()));
        tokio::time::sleep(Duration::from_secs(3)).await;
    }
    let mut thumbs = 0;
    let started = Instant::now();
    while started.elapsed() < Duration::from_secs(20) {
        thumbs = sent
            .iter()
            .filter(|(url, _)| stored(&service, &me, url, &TIMELINE))
            .count();
        if thumbs == sent.len() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let files = measured(
        &service,
        &me,
        "A: while an avatar never answers",
        &sent,
        Duration::from_secs(15),
    )
    .await;
    eprintln!("MEASURE A: thumbnails {thumbs} of 6, files {files} of 6");
    asking.abort();
    if let Some(took) = *first_took.lock().unwrap() {
        eprintln!("MEASURE one avatar request that is never answered ended after {took:?}");
    } else {
        eprintln!(
            "MEASURE one avatar request that is never answered was still open after {:?}",
            first_began.elapsed()
        );
    }

    assert_eq!(
        thumbs,
        sent.len(),
        "thumbnails held still by a request of the page"
    );
    assert_eq!(
        files,
        sent.len(),
        "files held still by a request of the page"
    );
    drop(proxy);
}

/// Pictures of link previews are fetched ahead at the sizes the cards read,
/// served from the same cache without hitting the homeserver again, honor
/// plain/encrypted/excluded-room/excluded-sender settings and never ask about
/// spoilered, `matrix.to`, X/Twitter, or quoted links; redactions remove both
/// the preview and its pictures, and 429 backoff is honored.
#[tokio::test(flavor = "multi_thread")]
async fn link_preview_pictures_are_prefetched_and_served_from_cache() {
    use dirac_protocol::prefetch::PrefetchLinkPreviews;
    use std::collections::HashMap;
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicUsize, Ordering};

    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(
        accounts.len() >= PREFETCH_ACCOUNTS.end,
        "this test needs accounts {PREFETCH_ACCOUNTS:?}"
    );
    let sender_dir = data_dir("prefetch-links-sender");
    let (sender_backend, sender_host) = start_with_host(&sender_dir).await;
    let mut sender_ui = Ui::connect(&sender_backend);
    let sender = login(
        &mut sender_ui,
        &homeserver,
        &accounts[PREFETCH_ACCOUNTS.start + 3],
    )
    .await;

    // Upload real PNGs to the homeserver so the mock preview_url endpoint can
    // point `og:image` at real `mxc://` URLs that the homeserver thumbnails
    // and serves normally.
    let article_mxc = upload(
        &mut sender_ui,
        &sender_host,
        &sender,
        "lp-article",
        png(640, 480, 11),
    )
    .await;
    let image_only_mxc = upload(
        &mut sender_ui,
        &sender_host,
        &sender,
        "lp-direct",
        png(512, 384, 12),
    )
    .await;
    let video_poster_mxc = upload(
        &mut sender_ui,
        &sender_host,
        &sender,
        "lp-poster",
        png(1600, 900, 13),
    )
    .await;
    let enc_mxc = upload(
        &mut sender_ui,
        &sender_host,
        &sender,
        "lp-enc",
        png(400, 300, 14),
    )
    .await;
    let retry_mxc = upload(
        &mut sender_ui,
        &sender_host,
        &sender,
        "lp-retry",
        png(320, 240, 15),
    )
    .await;

    let article_url = "https://example.org/story/alpha";
    let image_only_url = "https://example.org/pic/direct.png";
    let video_url = "https://example.org/watch/clip";
    let enc_url = "https://example.org/secret/doc";
    let forbidden_default_url = "https://example.org/never/default-off";
    let forbidden_enc_url = "https://example.org/never/enc-off";
    let forbidden_room_url = "https://example.org/never/room-excluded";
    let forbidden_sender_url = "https://example.org/never/sender-excluded";
    let forbidden_spoiler_url = "https://example.org/never/spoilered";
    let forbidden_quoted_url = "https://example.org/never/quoted";
    let retry_url = "https://example.org/rate-limited/one";

    let previews: HashMap<String, Value> = HashMap::from([
        (
            article_url.to_owned(),
            json!({
                "og:title": "Alpha Story",
                "og:description": "A regular article card",
                "og:image": article_mxc,
                "og:image:type": "image/png",
                "og:image:width": 640,
                "og:image:height": 480,
            }),
        ),
        (
            image_only_url.to_owned(),
            json!({
                "og:image": image_only_mxc,
                "og:image:type": "image/png",
                "og:image:width": 512,
                "og:image:height": 384,
            }),
        ),
        (
            video_url.to_owned(),
            json!({
                "og:title": "Clip",
                "og:video": "https://example.org/watch/clip.mp4",
                "og:video:type": "video/mp4",
                "og:image": video_poster_mxc,
                "og:image:type": "image/png",
                "og:image:width": 1600,
                "og:image:height": 900,
            }),
        ),
        (
            enc_url.to_owned(),
            json!({
                "og:title": "Encrypted link",
                "og:image": enc_mxc,
                "og:image:type": "image/png",
                "og:image:width": 400,
                "og:image:height": 300,
            }),
        ),
        (
            retry_url.to_owned(),
            json!({
                "og:title": "After 429",
                "og:image": retry_mxc,
                "og:image:type": "image/png",
                "og:image:width": 320,
                "og:image:height": 240,
            }),
        ),
    ]);

    let preview_hits = Arc::new(Mutex::new(Vec::<String>::new()));
    let media_hits = Arc::new(AtomicUsize::new(0));
    let retry_attempts = Arc::new(AtomicUsize::new(0));
    let proxy = {
        let previews = Arc::new(previews);
        let preview_hits = preview_hits.clone();
        let media_hits = media_hits.clone();
        let retry_attempts = retry_attempts.clone();
        Proxy::start(&homeserver, move |seen| {
            if seen.path.ends_with("/preview_url") {
                let target = url::form_urlencoded::parse(seen.query.as_bytes())
                    .find(|(k, _)| k == "url")
                    .map(|(_, v)| v.into_owned())
                    .unwrap_or_default();
                preview_hits.lock().unwrap().push(target.clone());
                if target == retry_url && retry_attempts.fetch_add(1, Ordering::Relaxed) == 0 {
                    return Verdict::AnswerWith(
                        429,
                        vec![("Retry-After", "1".to_owned())],
                        json!({
                            "errcode": "M_LIMIT_EXCEEDED",
                            "error": "slow down",
                            "retry_after_ms": 1000,
                        }),
                    );
                }
                if let Some(body) = previews.get(&target) {
                    return Verdict::Answer(200, body.clone());
                }
                return Verdict::Answer(200, json!({}));
            }
            if seen.path.contains("/media/") {
                media_hits.fetch_add(1, Ordering::Relaxed);
            }
            Verdict::Forward
        })
        .await
    };

    let dir = data_dir("prefetch-links");
    let (backend, _host, service) = start_prefetching(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &proxy.url, &accounts[PREFETCH_ACCOUNTS.start + 4]).await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;

    let plain_room = joined_from_invitation(
        &mut sender_ui,
        &mut ui,
        (&sender, &me),
        rooms,
        json!({ "name": "Links Plain" }),
    )
    .await;
    let excluded_room = joined_from_invitation(
        &mut sender_ui,
        &mut ui,
        (&sender, &me),
        rooms,
        json!({ "name": "Links AutoLoad Off" }),
    )
    .await;
    let secret_room = joined_from_invitation(
        &mut sender_ui,
        &mut ui,
        (&sender, &me),
        rooms,
        json!({
            "name": "Links Secret",
            "initial_state": [{
                "type": "m.room.encryption", "state_key": "",
                "content": { "algorithm": "m.megolm.v1.aes-sha2" },
            }],
        }),
    )
    .await;
    let sender_plain_tl = sender_ui
        .subscribe::<p::Timeline>(Some(&sender), live_timeline(&plain_room))
        .await;
    let sender_secret_tl = sender_ui
        .subscribe::<p::Timeline>(Some(&sender), live_timeline(&secret_room))
        .await;

    // 1. Default policy is off: nothing asks `/preview_url`.
    sender_ui
        .request::<p::TimelineSend>(
            Some(&sender),
            send(
                &plain_room,
                json!({ "msgtype": "m.text", "body": format!("off {forbidden_default_url}") }),
            ),
        )
        .await;
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert!(
        preview_hits.lock().unwrap().is_empty(),
        "default link-preview policy must never ask the homeserver"
    );

    // 2. Enable plain previews only, with `excluded_room` excluded.
    ui.request::<p::PrefetchSetLinkPreviews>(
        Some(&me),
        PrefetchLinkPreviews {
            plain: true,
            encrypted: false,
            excluded_rooms: vec![excluded_room.clone()],
            excluded_senders: vec![],
        },
    )
    .await;

    // Forbidden links: encrypted room while encrypted=false, excluded room,
    // spoilered link, matrix.to link, X/Twitter link, and quoted link.
    sender_ui
        .request::<p::TimelineSend>(
            Some(&sender),
            send(
                &secret_room,
                json!({ "msgtype": "m.text", "body": format!("enc {forbidden_enc_url}") }),
            ),
        )
        .await;
    sender_ui
        .request::<p::TimelineSend>(
            Some(&sender),
            send(
                &excluded_room,
                json!({ "msgtype": "m.text", "body": format!("ex {forbidden_room_url}") }),
            ),
        )
        .await;
    sender_ui
        .request::<p::TimelineSend>(
            Some(&sender),
            send(
                &plain_room,
                json!({
                    "msgtype": "m.text",
                    "body": format!(
                        "> <@someone:example.org> {forbidden_quoted_url}\n\n\
                         spoiler {forbidden_spoiler_url} \
                         https://matrix.to/#/#room:example.org \
                         https://x.com/alice/status/42"
                    ),
                    "format": "org.matrix.custom.html",
                    "formatted_body": format!(
                        "<mx-reply><blockquote>{forbidden_quoted_url}</blockquote></mx-reply>\
                         spoiler <span data-mx-spoiler>{forbidden_spoiler_url}</span> \
                         https://matrix.to/#/#room:example.org \
                         https://x.com/alice/status/42"
                    ),
                }),
            ),
        )
        .await;
    // Wait until the sync has delivered those events, then verify zero lookups.
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert!(
        preview_hits.lock().unwrap().is_empty(),
        "disallowed/encrypted/spoiler/matrix.to/twitter/quoted links must not be fetched: {:?}",
        *preview_hits.lock().unwrap()
    );

    // 3. Regular article card, direct image link, video poster, plus a repeat
    //    of the article link (which must be deduplicated).
    let used_before = service.used(Period::Hour);
    sender_ui
        .request::<p::TimelineSend>(
            Some(&sender),
            send(
                &plain_room,
                json!({
                    "msgtype": "m.text",
                    "body": format!("read {article_url} and see {image_only_url} and {video_url}"),
                }),
            ),
        )
        .await;
    let article_item_id = sender_ui
        .wait(sender_plain_tl, "article message sent", |r| {
            r.list
                .iter()
                .find(|item| {
                    item["body"]["content"]["body"]
                        .as_str()
                        .is_some_and(|b| b.contains(article_url))
                        && item["eventId"].is_string()
                })
                .and_then(|item| item["id"].as_str().map(str::to_owned))
        })
        .await;
    let card_thumb = Format::Thumbnail {
        crop: false,
        width: 256,
        height: 256,
    };
    let poster_thumb = Format::Thumbnail {
        crop: false,
        width: 1280,
        height: 1280,
    };
    until_stored("article card 256x256 thumbnail", || {
        stored(&service, &me, &article_mxc, &card_thumb)
    })
    .await;
    until_stored("article card full image", || {
        stored(&service, &me, &article_mxc, &Format::File)
    })
    .await;
    until_stored("direct image-only link full image", || {
        stored(&service, &me, &image_only_mxc, &Format::File)
    })
    .await;
    until_stored("video preview 1280x1280 poster", || {
        stored(&service, &me, &video_poster_mxc, &poster_thumb)
    })
    .await;
    assert!(
        !stored(&service, &me, &image_only_mxc, &card_thumb),
        "image-only link reads Format::File directly, no extra 256x256 thumbnail"
    );
    assert!(
        service.used(Period::Hour) > used_before,
        "preview JSON and images count against the network meter"
    );

    // Repeat the article link: must NOT ask `/preview_url` again.
    let hits_before_repeat = preview_hits.lock().unwrap().len();
    sender_ui
        .request::<p::TimelineSend>(
            Some(&sender),
            send(
                &plain_room,
                json!({ "msgtype": "m.text", "body": format!("again {article_url}") }),
            ),
        )
        .await;
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert_eq!(
        preview_hits.lock().unwrap().len(),
        hits_before_repeat,
        "duplicate link on the same day must not re-query /preview_url"
    );

    // 4. Open the room and read the exact preview_url + media requests the cards
    //    issue: ZERO requests may reach the homeserver.
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64;
    let day = (now_ms / (24 * 60 * 60 * 1000)) * (24 * 60 * 60 * 1000);
    let preview_hits_before_open = preview_hits.lock().unwrap().len();
    let media_hits_before_open = media_hits.load(Ordering::Relaxed);

    for (u, expected_title) in [
        (article_url, Some("Alpha Story")),
        (image_only_url, None),
        (video_url, Some("Clip")),
    ] {
        let answer = ui
            .request::<p::RawRequest>(
                Some(&me),
                RawRequestParams {
                    method: "GET".to_owned(),
                    path: "/_matrix/client/v1/media/preview_url".to_owned(),
                    query: Some(vec![
                        ("url".to_owned(), u.to_owned()),
                        ("ts".to_owned(), day.to_string()),
                    ]),
                    body: None,
                },
            )
            .await;
        assert_eq!(answer["og:title"].as_str(), expected_title);
    }

    // Exact card media reads: 256x256 scale + File for article, File for
    // image-only, 1280x1280 scale for video poster.
    let card_req = MediaRequestParameters {
        source: MediaSource::Plain(article_mxc.as_str().into()),
        format: MediaFormat::Thumbnail(matrix_sdk::media::MediaThumbnailSettings::new(
            256u32.into(),
            256u32.into(),
        )),
    };
    let card_bytes = backend.media_content(&me, &card_req).await.unwrap();
    assert!(!card_bytes.is_empty());

    let article_full = backend
        .media_content(
            &me,
            &MediaRequestParameters {
                source: MediaSource::Plain(article_mxc.as_str().into()),
                format: MediaFormat::File,
            },
        )
        .await
        .unwrap();
    assert_eq!(article_full, png(640, 480, 11));

    let direct_full = backend
        .media_content(
            &me,
            &MediaRequestParameters {
                source: MediaSource::Plain(image_only_mxc.as_str().into()),
                format: MediaFormat::File,
            },
        )
        .await
        .unwrap();
    assert_eq!(direct_full, png(512, 384, 12));

    let poster_bytes = backend
        .media_content(
            &me,
            &MediaRequestParameters {
                source: MediaSource::Plain(video_poster_mxc.as_str().into()),
                format: MediaFormat::Thumbnail(matrix_sdk::media::MediaThumbnailSettings::new(
                    1280u32.into(),
                    1280u32.into(),
                )),
            },
        )
        .await
        .unwrap();
    assert!(!poster_bytes.is_empty());

    assert_eq!(
        preview_hits.lock().unwrap().len(),
        preview_hits_before_open,
        "opening the room must serve all 3 /preview_url JSONs from cache"
    );
    assert_eq!(
        media_hits.load(Ordering::Relaxed),
        media_hits_before_open,
        "opening the room must serve all 4 preview images from cache"
    );

    // 5. Excluded sender: never queried even when plain=true.
    ui.request::<p::PrefetchSetLinkPreviews>(
        Some(&me),
        PrefetchLinkPreviews {
            plain: true,
            encrypted: false,
            excluded_rooms: vec![],
            excluded_senders: vec![sender.clone()],
        },
    )
    .await;
    let hits_before_filtered = preview_hits.lock().unwrap().len();
    sender_ui
        .request::<p::TimelineSend>(
            Some(&sender),
            send(
                &plain_room,
                json!({ "msgtype": "m.text", "body": format!("filtered {forbidden_sender_url}") }),
            ),
        )
        .await;
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert_eq!(
        preview_hits.lock().unwrap().len(),
        hits_before_filtered,
        "excluded sender must not trigger /preview_url"
    );

    // 6. Encrypted previews enabled: link in encrypted room IS pre-fetched and
    //    served from cache with zero extra hits.
    ui.request::<p::PrefetchSetLinkPreviews>(
        Some(&me),
        PrefetchLinkPreviews {
            plain: true,
            encrypted: true,
            excluded_rooms: vec![],
            excluded_senders: vec![],
        },
    )
    .await;
    sender_ui
        .request::<p::TimelineSend>(
            Some(&sender),
            send(
                &secret_room,
                json!({ "msgtype": "m.text", "body": format!("secret {enc_url}") }),
            ),
        )
        .await;
    sender_ui
        .wait(sender_secret_tl, "encrypted link sent", |r| {
            r.list
                .iter()
                .any(|item| {
                    item["body"]["content"]["body"]
                        .as_str()
                        .is_some_and(|b| b.contains(enc_url))
                        && item["eventId"].is_string()
                })
                .then_some(())
        })
        .await;
    until_stored("encrypted room preview 256x256 thumbnail", || {
        stored(&service, &me, &enc_mxc, &card_thumb)
    })
    .await;
    let enc_preview_hits = preview_hits.lock().unwrap().len();
    let enc_media_hits = media_hits.load(Ordering::Relaxed);
    let enc_answer = ui
        .request::<p::RawRequest>(
            Some(&me),
            RawRequestParams {
                method: "GET".to_owned(),
                path: "/_matrix/client/v1/media/preview_url".to_owned(),
                query: Some(vec![
                    ("url".to_owned(), enc_url.to_owned()),
                    ("ts".to_owned(), day.to_string()),
                ]),
                body: None,
            },
        )
        .await;
    assert_eq!(enc_answer["og:title"], "Encrypted link");
    let enc_thumb = backend
        .media_content(
            &me,
            &MediaRequestParameters {
                source: MediaSource::Plain(enc_mxc.as_str().into()),
                format: MediaFormat::Thumbnail(matrix_sdk::media::MediaThumbnailSettings::new(
                    256u32.into(),
                    256u32.into(),
                )),
            },
        )
        .await
        .unwrap();
    assert!(!enc_thumb.is_empty());
    assert_eq!(preview_hits.lock().unwrap().len(), enc_preview_hits);
    assert_eq!(media_hits.load(Ordering::Relaxed), enc_media_hits);

    // 7. 429 Retry-After on `/preview_url`: backs off and succeeds on retry.
    sender_ui
        .request::<p::TimelineSend>(
            Some(&sender),
            send(
                &plain_room,
                json!({ "msgtype": "m.text", "body": format!("retry {retry_url}") }),
            ),
        )
        .await;
    until_stored("preview after 429 retry", || {
        stored(&service, &me, &retry_mxc, &card_thumb)
    })
    .await;
    assert_eq!(retry_attempts.load(Ordering::Relaxed), 2);

    // 8. Redaction removes the preview JSON and all of its pictures.
    sender_ui
        .request::<p::TimelineRedact>(
            Some(&sender),
            RedactParams {
                room_id: plain_room.clone(),
                focus: Focus::Live,
                show_hidden: false,
                item_id: article_item_id,
                reason: None,
            },
        )
        .await;
    until_stored("redacted link preview images removed", || {
        !stored(&service, &me, &article_mxc, &card_thumb)
            && !stored(&service, &me, &article_mxc, &Format::File)
            && !stored(&service, &me, &image_only_mxc, &Format::File)
            && !stored(&service, &me, &video_poster_mxc, &poster_thumb)
    })
    .await;

    let total_previews = preview_hits.lock().unwrap().len();
    let total_media = media_hits.load(Ordering::Relaxed);
    eprintln!(
        "MEASURE link previews: {total_previews} /preview_url calls (incl 1 retry), {total_media} media calls"
    );

    drop(ui);
    backend.shutdown().await;
    drop(proxy);
}
