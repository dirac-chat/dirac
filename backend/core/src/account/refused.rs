//! Finds out soon that a homeserver that refused everything takes requests
//! again.
//!
//! While a homeserver refuses (`http_client::gate` of the SDK), one request at
//! a time finds out whether it still does, whoever sends it. The syncs wait on
//! their own as well, longer with each refusal, and often nothing else is to
//! be sent. So while someone looks at the app, the homeserver is asked here for
//! its versions, which costs it the least, whenever it is time for one request
//! and no other goes. Once it takes requests again, whichever showed that, the
//! syncs go on at once.
//!
//! One that refuses only the syncs is overloaded, and is asked no more for
//! that: a single question tells the two apart, and the syncs then go by their
//! own waits, which grow.

use std::{sync::Arc, time::Duration};

use matrix_sdk::{Client, Refusing, config::RequestConfig, ruma::time::Instant, sleep::sleep};

use super::Active;

/// The least time between two such questions, where the gate has no pause: the
/// question failed on its way.
const AGAIN_AFTER: Duration = Duration::from_secs(1);

/// How long the answer is waited for.
const ANSWER_WAIT: Duration = Duration::from_secs(10);

/// How often in a row the syncs are told that the homeserver takes requests
/// again, with none of them answered since.
const TOLD_IN_A_ROW: u32 = 3;

/// Watches for as long as the account runs.
pub(super) async fn watch(active: Arc<Active>) {
    let Some(mut refusing) = matrix_sdk::homeserver_refusing(&active.client.homeserver()) else {
        return;
    };
    // Since a sync was answered: how often the syncs were told, and whether
    // the homeserver was asked while only they were refused.
    let (mut told, mut asked_for_syncs, mut since) = (0, false, Instant::now());
    while refusing.wait_for(|now| !now.is_nothing()).await.is_ok() {
        let answered = active.sync.health().room_list.answered;
        if answered.is_some_and(|at| at > since) {
            (told, asked_for_syncs) = (0, false);
        }
        since = Instant::now();
        let mut everything = false;
        loop {
            let now = *refusing.borrow_and_update();
            match now {
                Refusing::Nothing => break,
                Refusing::Everything => everything = true,
                Refusing::Syncs => {}
            }
            let may_ask = match now {
                Refusing::Syncs => !asked_for_syncs,
                _ => told < TOLD_IN_A_ROW,
            };
            asked_for_syncs |= now == Refusing::Syncs;
            let asked = async {
                if !may_ask {
                    std::future::pending::<()>().await;
                }
                if active.client.sync_in_view() && !active.ended.get() {
                    ask(&active.client).await;
                }
                sleep(AGAIN_AFTER).await;
            };
            tokio::select! {
                biased;
                changed = refusing.changed() => if changed.is_err() { return },
                () = asked => {}
            }
        }
        if everything && told < TOLD_IN_A_ROW {
            tracing::info!("the homeserver takes requests again");
            told += 1;
            active.client.want_sync();
        }
    }
}

/// Asks the homeserver for its versions, once it is time for that. What comes
/// of it is noted by the SDK, as of any request.
async fn ask(client: &Client) {
    let config = RequestConfig::new()
        .disable_retry()
        .skip_auth()
        .uncached()
        .timeout(ANSWER_WAIT);
    let _ = client.fetch_server_versions(Some(config)).await;
}
