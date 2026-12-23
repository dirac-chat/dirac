//! Finds out soon that a homeserver that was out of reach can be reached
//! again.
//!
//! The syncs ask that themselves, one check after another. On a far network
//! that comes and goes, a check sent while nothing gets through is waited for
//! long after everything does again, and the next needs a connection first,
//! which takes several times there and back. Someone looks at the app
//! meanwhile. So while one does, the homeserver is asked every few seconds
//! over connections of their own, whatever came of those before, and with the
//! first that work the syncs, and what waits to be sent, go on. While nothing
//! gets through, the homeserver hears nothing of it.

use std::{sync::Arc, time::Duration};

use futures_util::{FutureExt, StreamExt, stream::FuturesUnordered};
use matrix_sdk::{ruma::time::Instant, sleep::sleep};
use matrix_sdk_ui::sync_service::State;

use super::Active;
use crate::{
    host::Host,
    transport::{Connected, connect},
};

/// How often is looked at whether the homeserver is out of reach.
const LOOK_EVERY: Duration = Duration::from_secs(1);

/// For how long it must have been: a single connection that was cut is made
/// again by then.
const AWAY_FOR: Duration = Duration::from_secs(5);

/// How often it is asked, and once it has been away for [`LONG`], when it is
/// mostly the homeserver that is down.
const ASK_EVERY: Duration = Duration::from_secs(4);
const ASK_LATER_EVERY: Duration = Duration::from_secs(15);
const LONG: Duration = Duration::from_secs(20 * 60);

/// How long an answer is waited for, connection included.
const WAIT: Duration = Duration::from_secs(20);

/// How long the syncs have to hear from it themselves before it is asked
/// again.
const TAKEN_UP_WITHIN: Duration = Duration::from_secs(15);

/// How long the first answer to syncs that go on again takes at most.
const TAKES_UP: Duration = Duration::from_secs(6);

/// For how long someone at the app has waited for a homeserver out of reach.
fn away(active: &Active) -> Option<Duration> {
    if !active.client.sync_in_view() || active.ended.get() {
        return None;
    }
    let since = active.client.http_client().unreachable_since()?;
    Some(since.elapsed()).filter(|away| *away >= AWAY_FOR)
}

/// Watches for as long as the account runs.
pub(super) async fn watch(active: Arc<Active>, host: Arc<dyn Host>, connected: Connected) {
    let mut states = active.sync.state();
    // When the syncs last found by themselves that they can go on.
    let mut resumed = None;
    loop {
        sleep(LOOK_EVERY).await;
        // Seen up to here.
        while states.next().now_or_never().flatten().is_some() {}
        let mut asked = FuturesUnordered::new();
        while let Some(away) = away(&active) {
            let base = active.client.homeserver().to_string();
            let proxy = host.proxy();
            asked.push(async move { connect(&base, proxy, WAIT).await });
            let every = if away < LONG {
                ASK_EVERY
            } else {
                ASK_LATER_EVERY
            };
            let next = sleep(every);
            tokio::pin!(next);
            let reached = loop {
                tokio::select! {
                    Some(answer) = asked.next() => if answer.is_some() { break answer },
                    state = states.next() => match state {
                        Some(State::Running) => resumed = Some(Instant::now()),
                        Some(_) => resumed = None,
                        None => return,
                    },
                    () = &mut next => break None,
                }
            };
            let Some(clients) = reached else { continue };
            // The syncs got through themselves, or are about to: asked over
            // other connections now, they would only be answered twice.
            let resuming = resumed.is_some_and(|at| at.elapsed() < TAKES_UP);
            if self::away(&active).is_none() || resuming {
                continue;
            }
            tracing::info!("the homeserver can be reached again");
            asked.clear();
            connected.keep(clients);
            active.client.renew_sync();
            sleep(TAKEN_UP_WITHIN).await;
        }
    }
}
