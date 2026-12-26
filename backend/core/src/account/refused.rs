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
use tokio::sync::watch;

use super::Active;

/// The least time between two such questions, where the gate has no pause: the
/// question settled nothing. Counted from the last answer to anyone, and
/// tripled each time, up to the longest.
const AGAIN_AFTER: Duration = Duration::from_secs(2);
const AGAIN_AT_MOST: Duration = Duration::from_secs(30);

/// How often is looked at whether the homeserver can be reached, while it
/// cannot: finding that out is for `back`.
const LOOK_EVERY: Duration = Duration::from_secs(1);

/// How long the answer is waited for.
const ANSWER_WAIT: Duration = Duration::from_secs(10);

/// How often in a row the syncs are told that the homeserver takes requests
/// again, with none of them answered since.
const TOLD_IN_A_ROW: u32 = 3;

/// Watches for as long as the account runs.
pub(super) async fn watch(active: Arc<Active>) {
    let homeserver = active.client.homeserver();
    let Some(mut refusing) = matrix_sdk::homeserver_refusing(&homeserver) else {
        return;
    };
    let mut in_view = active.in_view.subscribe();
    // Since a sync was answered: how often the syncs were told, and whether
    // the homeserver was asked while only they were refused.
    let (mut told, mut asked_for_syncs, mut since) = (0, false, Instant::now());
    while refusing.wait_for(|now| !now.is_nothing()).await.is_ok() {
        let answered = active.sync.health().room_list.answered;
        if answered.is_some_and(|at| at > since) {
            (told, asked_for_syncs) = (0, false);
        }
        since = Instant::now();
        let (mut everything, mut again) = (false, AGAIN_AFTER);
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
            let asked = async {
                if !may_ask || active.ended.get() {
                    std::future::pending::<()>().await;
                }
                may_be_asked(&active, &mut in_view).await;
                asked_for_syncs |= now == Refusing::Syncs;
                ask(&active.client).await;
                let asked = Instant::now();
                if matrix_sdk::homeserver_refused_until(&homeserver).is_some() {
                    again = AGAIN_AFTER;
                }
                // Another's answer in that time settled nothing either.
                while let Some(left) = left_of(again, asked, &homeserver) {
                    sleep(left).await;
                }
                again = (again * 3).min(AGAIN_AT_MOST);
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

/// What is left of `wait` since the homeserver last answered anyone, or since
/// it was `asked` here.
fn left_of(wait: Duration, asked: Instant, homeserver: &url::Url) -> Option<Duration> {
    let answered = matrix_sdk::homeserver_answered_at(homeserver);
    let since = answered.map_or(asked, |answered| answered.max(asked));
    wait.checked_sub(since.elapsed())
        .filter(|left| !left.is_zero())
}

/// Waits until someone looks at the app and the homeserver can be reached, as
/// far as is known.
async fn may_be_asked(active: &Active, in_view: &mut watch::Receiver<usize>) {
    loop {
        if in_view.wait_for(|windows| *windows > 0).await.is_err() {
            std::future::pending::<()>().await;
        }
        if active.client.http_client().unreachable_since().is_none() {
            return;
        }
        sleep(LOOK_EVERY).await;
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
