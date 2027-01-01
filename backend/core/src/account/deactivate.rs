//! Closing the account on its homeserver for good (`POST /account/deactivate`).
//!
//! The deletion is recorded in the registry, bound to the sign-in that asks,
//! before the request goes out: no record, no request. Only the homeserver's
//! own answers decide what the user is told, and only a success says
//! anything for sure: it is a deletion. Dirac never says that an account was
//! not deleted. An attempt that came to nothing (only the homeserver's
//! questions were answered, or it has no such request) leaves the record as
//! it was before it; a refusal of the homeserver's own, with the session
//! working right after, is shown as such; anything else is not known. Each
//! of these records, and that of the provider's page, stays across restarts
//! until the sign-in goes or a look long enough after the attempt ended
//! finds the same session working (`settle_deletion`), which takes it away
//! without a word. Nothing of the account
//! is deleted on this device before the homeserver answered that it closed
//! it; from that answer on, nothing of it is to stay: its removal is
//! recorded at once, then done, and the backend takes the account off the
//! list by itself.

use std::{sync::Arc, time::Duration};

use dirac_protocol::{
    BackendError, ErrorCode,
    accounts::{DeactivateParams, Deactivated, DeletionLook, NotePageDeletion},
};
use matrix_sdk::{
    HttpError,
    config::RequestConfig,
    executor::spawn,
    ruma::api::{
        client::account::{deactivate, whoami},
        error::{ErrorBody, ErrorKind, FromHttpResponseError},
    },
};

use super::{
    Active, Bound, Claims, Cleanup, CleanupOp, DeletionChange, DeletionHow, Ends, Inner, Phase,
    uia::Refusal,
};
use crate::{conn::Asker, error::IntoBackendError, error::Result, host::Host};

/// How long the homeserver may take to answer. It signs every device out and
/// clears the profile, in each room for some homeservers, before it answers:
/// a while for an account in many rooms. The request is sent once.
const PATIENCE: Duration = Duration::from_secs(300);

/// How long a look at the session may take.
const LOOK_PATIENCE: Duration = Duration::from_secs(30);

use crate::util::now_ms;

/// What one request came to.
enum Sent {
    /// The homeserver answered that it closed the account.
    Closed,
    /// It has no such request.
    NotOffered,
    /// The homeserver refused the request with a Matrix error of its own:
    /// nothing was done, if the session still works.
    Refused(BackendError),
    /// No answer of the homeserver's own to the request (with what came):
    /// whether it closed the account is not known.
    Unclear(BackendError),
}

/// What a look at the session found.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Look {
    /// It works, as the account's user and device.
    Works,
    /// The homeserver no longer takes it.
    Ended,
    /// No answer that says either: none came, or one that names someone
    /// else.
    Unclear,
}

impl Look {
    fn shown(self) -> DeletionLook {
        match self {
            Look::Works => DeletionLook::Open,
            Look::Ended => DeletionLook::SessionEnded,
            Look::Unclear => DeletionLook::Unreachable,
        }
    }
}

impl Inner {
    /// Closes the account on its homeserver, asking the user what the
    /// homeserver asks first, and once it answered that it did, removes the
    /// account from this device. One at a time, whichever tab asks.
    pub(super) async fn delete_account(
        &self,
        bound: &Bound,
        params: DeactivateParams,
        asker: &Asker,
    ) -> Result<Deactivated> {
        let Ok(_deleting) = self.deleting.try_lock() else {
            return Err(BackendError::new(
                ErrorCode::Conflict,
                "a deletion of this account is under way already",
            ));
        };
        let active = self.bound(bound).await?;
        let sign_in = active.sign_in.clone();
        self.claims
            .deletion(
                &self.slot,
                DeletionChange::Asked {
                    sign_in: sign_in.clone(),
                    how: DeletionHow::App,
                },
            )
            .await
            .map_err(|mut error| {
                error.message = format!("recording the deletion: {}", error.message);
                error
            })?;
        let sent = active.send_deactivation(params, asker).await;
        let nothing = DeletionChange::CameToNothing {
            sign_in: sign_in.clone(),
        };
        match sent {
            Ok(Sent::Closed) => Ok(self.remove_deleted(active).await),
            Ok(Sent::NotOffered) => {
                self.deletion_ends(nothing).await;
                Ok(Deactivated::NotOffered)
            }
            Ok(Sent::Refused(error)) => {
                // A refusal can be the answer to the same request sent again
                // (a browser does that when the connection broke before the
                // answer came), while or after the first one closed the
                // account: shown as a refusal only while the session works
                // right after, as this user and device, and even then the
                // record stays until a later look (`settle_deletion`).
                let look = active.look().await;
                if look == Look::Works {
                    let at = now_ms();
                    self.deletion_ends(DeletionChange::Refused { sign_in, at })
                        .await;
                    self.settle_later(&active);
                    Ok(Deactivated::Refused {
                        reason: error.message,
                    })
                } else {
                    tracing::warn!(%error.message, "a refusal of closing the account, and the session gone");
                    let at = now_ms();
                    self.deletion_ends(DeletionChange::NotKnown { sign_in, at })
                        .await;
                    self.settle_later(&active);
                    Ok(Deactivated::Unknown { look: look.shown() })
                }
            }
            Ok(Sent::Unclear(error)) => {
                tracing::warn!(%error.message, "no clear answer to closing the account");
                let look = active.look().await;
                let at = now_ms();
                self.deletion_ends(DeletionChange::NotKnown { sign_in, at })
                    .await;
                self.settle_later(&active);
                Ok(Deactivated::Unknown { look: look.shown() })
            }
            // The homeserver's questions were not answered (the user gave
            // up, or the UI went), or asked too often: every request sent
            // was answered with a question, so nothing was done.
            Err(error) => {
                self.deletion_ends(nothing).await;
                Err(error)
            }
        }
    }

    /// Records how a deletion request ended. A registry that cannot store
    /// that keeps the record, which then says, wrongly but safely, that the
    /// outcome is not known.
    async fn deletion_ends(&self, change: DeletionChange) {
        if let Err(error) = self.claims.deletion(&self.slot, change).await {
            tracing::warn!(%error, "could not record how a deletion ended");
        }
    }

    /// Looks at the session once the record of the attempt that just ended
    /// may be settled (`settle_deletion`).
    fn settle_later(&self, active: &Arc<Active>) {
        active.keep(spawn(settle_deletion(
            self.host.clone(),
            self.slot.clone(),
            self.claims.clone(),
            active.clone(),
        )));
    }

    /// `account.notePageDeletion`.
    pub(super) async fn note_page_deletion(&self, params: NotePageDeletion) -> Result<()> {
        let Ok(_deleting) = self.deleting.try_lock() else {
            return Err(BackendError::new(
                ErrorCode::Conflict,
                "a deletion of this account is under way already",
            ));
        };
        let change = if params.opening {
            DeletionChange::Asked {
                sign_in: params.sign_in,
                how: DeletionHow::Page,
            }
        } else {
            // Not opened: what was recorded before it stays.
            DeletionChange::CameToNothing {
                sign_in: params.sign_in,
            }
        };
        let opening = matches!(change, DeletionChange::Asked { .. });
        self.claims.deletion(&self.slot, change).await?;
        if opening {
            let active = match &*self.phase.borrow() {
                Phase::Active(active) => Some(active.clone()),
                _ => None,
            };
            if let Some(active) = active {
                self.settle_later(&active);
            }
        }
        Ok(())
    }

    /// The account its homeserver closed goes from this device: recorded
    /// first, so that whatever stops this part way, the next start finishes
    /// it, then everything of it deleted, without a logout (the homeserver
    /// ended its sessions) and without keeping anything to end later. The
    /// backend then takes the slot off the list (`Claims::cleanup_stopped`).
    async fn remove_deleted(&self, active: Arc<Active>) -> Deactivated {
        let cleanup = Cleanup {
            op: CleanupOp::Deleted,
            sign_in: Some(active.sign_in.clone()),
            stores: active.stores.clone(),
            ends: Ends::Removed,
        };
        drop(active);
        self.finish_deleted(cleanup).await
    }

    /// `account.finishDeletion`: the removal of a deletion its homeserver
    /// confirmed in this run, which could not be recorded then.
    pub(super) async fn finish_deletion(&self) -> Result<Deactivated> {
        let Ok(_deleting) = self.deleting.try_lock() else {
            return Err(BackendError::new(
                ErrorCode::Conflict,
                "a deletion of this account is under way already",
            ));
        };
        let cleanup = self.confirmed.lock().unwrap().clone();
        match cleanup {
            Some(cleanup) => Ok(self.finish_deleted(cleanup).await),
            None => Err(BackendError::not_found(
                "no confirmed deletion of this account waits to be finished",
            )),
        }
    }

    async fn finish_deleted(&self, cleanup: Cleanup) -> Deactivated {
        let sign_in = cleanup.sign_in.clone().unwrap_or_default();
        match self.record_cleanup(cleanup.clone()).await {
            Ok(_) => {}
            Err(error) if error.code == ErrorCode::Conflict => {
                // The slot runs another sign-in now: it, its entry and its
                // stores stay, and nothing is kept to finish.
                tracing::warn!(%error, "the deleted account was signed in to again meanwhile");
                *self.confirmed.lock().unwrap() = None;
                return Deactivated::Replaced;
            }
            Err(error) => {
                // Kept for `account.finishDeletion`, and shown as confirmed
                // to every tab for as long as this run lasts. Nothing is
                // deleted on a removal that is not recorded, and nothing
                // else ends the session.
                *self.confirmed.lock().unwrap() = Some(cleanup);
                self.deletion_ends(DeletionChange::Confirmed {
                    sign_in: sign_in.clone(),
                })
                .await;
                tracing::error!(%error, "could not record the removal of the deleted account");
                return Deactivated::Closed {
                    recorded: false,
                    removed: false,
                    error: Some(error.message),
                };
            }
        }
        *self.confirmed.lock().unwrap() = None;
        let wiped = self.wipe().await;
        // The backend does the rest (the page's part, the registry's entry)
        // once nothing runs any more.
        self.claims.cleanup_stopped(&self.slot).await;
        match wiped {
            Ok(_) => Deactivated::Closed {
                recorded: true,
                removed: true,
                error: None,
            },
            Err(error) => Deactivated::Closed {
                recorded: true,
                removed: false,
                error: Some(error.message),
            },
        }
    }

    /// `account.deletionCheck`: what can be seen of the account's deletion
    /// now.
    pub(super) async fn deletion_check(&self) -> DeletionLook {
        if self.deleting.try_lock().is_err() {
            return DeletionLook::UnderWay;
        }
        if self.confirmed.lock().unwrap().is_some()
            || matches!(
                super::stored_cleanup(self.host.as_ref(), &self.slot).await,
                Ok(Some(cleanup)) if cleanup.op == CleanupOp::Deleted
            )
        {
            return DeletionLook::Deleted;
        }
        let active = match &*self.phase.borrow() {
            Phase::Active(active) => Some(active.clone()),
            _ => None,
        };
        match active {
            Some(active) => active.look().await.shown(),
            None if self.shown_refused() => DeletionLook::SessionEnded,
            None => DeletionLook::Unreachable,
        }
    }
}

impl Active {
    /// Sends the request once: never again after a refreshed access token
    /// (`no_replay`; the token was refused, so nothing was done), and in a
    /// browser never after a redirect, which would send the password on.
    async fn send_deactivation(&self, params: DeactivateParams, asker: &Asker) -> Result<Sent> {
        let config = RequestConfig::default()
            .no_replay()
            .although_over()
            .timeout(PATIENCE);
        let erase = params.erase;
        self.uia(asker)
            .run(|auth| async move {
                let mut request = deactivate::v3::Request::new();
                request.auth = auth;
                request.erase = erase;
                match self.client.send(request).with_request_config(config).await {
                    Ok(_) => Ok(Sent::Closed),
                    Err(error) => sent_after(error),
                }
            })
            .await
            .map_err(|mut error| {
                error.message = format!("closing the account: {}", error.message);
                error
            })
    }

    /// Whether the homeserver takes the session now (a refreshed token
    /// counts) as this account's user and device: the account was there
    /// then if it does.
    async fn look(&self) -> Look {
        let look = self
            .client
            .send(whoami::v3::Request::new())
            .with_request_config(
                RequestConfig::default()
                    .disable_retry()
                    .although_over()
                    .timeout(LOOK_PATIENCE),
            )
            .await;
        match look {
            Ok(answer) => {
                let device = self.client.device_id();
                // An answer that does not name the device says nothing of
                // this session.
                let same_device = matches!(
                    (&answer.device_id, device),
                    (Some(answered), Some(own)) if answered == own
                );
                if answer.user_id == self.user_id && same_device {
                    Look::Works
                } else {
                    tracing::warn!("the session answered as someone else");
                    Look::Unclear
                }
            }
            Err(error) => {
                let error = error.into_backend_error();
                if unknown_token(&error) {
                    Look::Ended
                } else {
                    tracing::warn!(%error.message, "could not look at the session");
                    Look::Unclear
                }
            }
        }
    }
}

/// Takes the record of a deletion away once a look, long enough after its
/// attempt ended (`Deletion::settles_after`), finds the session still
/// working as this user and device: a refusal that was not the answer to an
/// earlier request still being carried out, an answer that got lost and
/// was not a deletion, a provider's page left without deleting. A record of
/// a request the app stopped in waits from this start on. Started when an
/// attempt ends and at each start of the account; nothing is said either
/// way, and a record of an attempt under way again is left alone.
pub(super) async fn settle_deletion(
    host: Arc<dyn Host>,
    slot: String,
    claims: Arc<dyn Claims>,
    active: Arc<Active>,
) {
    let Ok(Some(deletion)) = super::stored_deletion(host.as_ref(), &slot).await else {
        return;
    };
    if deletion.sign_in != active.sign_in {
        return;
    }
    let ended_at = match deletion.ended_at {
        Some(at) => at,
        None => {
            let at = now_ms();
            let waits = DeletionChange::Waits {
                sign_in: active.sign_in.clone(),
                at,
            };
            if claims.deletion(&slot, waits).await.is_err() {
                return;
            }
            // Under way in this run: its end starts a look of its own.
            match super::stored_deletion(host.as_ref(), &slot).await {
                Ok(Some(now)) if now.ended_at == Some(at) => at,
                _ => return,
            }
        }
    };
    let due = ended_at.saturating_add(deletion.settles_after());
    let wait = due.saturating_sub(now_ms());
    if wait > 0 {
        matrix_sdk::sleep::sleep(Duration::from_millis(wait)).await;
    }
    // A session shown as ended asks for nothing by itself: the next start
    // looks.
    if !active.ended.get() && active.look().await == Look::Works {
        let settled = DeletionChange::Settled {
            sign_in: active.sign_in.clone(),
            ended_at,
        };
        if let Err(error) = claims.deletion(&slot, settled).await {
            tracing::warn!(%error, "could not take away the record of a deletion");
        }
    }
}

/// What a failed request means for the command.
fn sent_after(error: HttpError) -> std::result::Result<Sent, Refusal> {
    // The homeserver's questions, or a wrong answer to one (asked again).
    if error.as_uiaa_response().is_some() {
        return Err(Refusal::from_http(error));
    }
    // A homeserver whose accounts an OAuth 2.0 provider manages (Synapse
    // with Matrix Authentication Service) does not know the endpoint.
    if not_offered(&error) {
        return Ok(Sent::NotOffered);
    }
    let refused = refused(&error);
    let error = error.into_backend_error();
    Ok(if refused {
        Sent::Refused(error)
    } else {
        Sent::Unclear(error)
    })
}

/// Whether the homeserver refused the request with a Matrix error of its
/// own, which says that it did not carry it out, if the session still
/// works after it (see `delete_account`): a client error with a Matrix
/// error body. An access token that expired (`soft_logout`) counts; one the
/// homeserver does not know does not: a browser sends a request again by
/// itself when the connection that carried it broke before the answer came,
/// and the homeserver that closed the account on the first one no longer
/// knows the token the second one carries. Nor does an account that is
/// deactivated already, or a rate limit, which a request sent again meets
/// as well. A failed renewal of the token says nothing either (a closed
/// account has none left), nor does a redirect (refused, wherever it was
/// met: by the request or by the renewal of its token), a server error, a
/// gateway's or a proxy's page, or a success whose body is not the
/// endpoint's.
fn refused(error: &HttpError) -> bool {
    match error {
        HttpError::Api(api) if matches!(**api, FromHttpResponseError::Deserialization(_)) => false,
        _ => error.as_client_api_error().is_some_and(|api| {
            api.status_code.is_client_error()
                && api.status_code.as_u16() != 429
                && matches!(api.body, ErrorBody::Standard(_))
                && match api.error_kind() {
                    Some(ErrorKind::UnknownToken(data)) => data.soft_logout,
                    Some(ErrorKind::UserDeactivated | ErrorKind::LimitExceeded(_)) => false,
                    _ => true,
                }
        }),
    }
}

/// Whether the homeserver says it has no such request: unknown, or not
/// taken with this method (404 or 405 `M_UNRECOGNIZED`).
fn not_offered(error: &HttpError) -> bool {
    error.is_endpoint_not_implemented()
        || error.as_client_api_error().is_some_and(|api| {
            api.status_code.as_u16() == 405
                && matches!(api.error_kind(), Some(ErrorKind::Unrecognized))
        })
}

/// Whether the homeserver no longer knows the session the request carried.
fn unknown_token(error: &BackendError) -> bool {
    error
        .matrix
        .as_ref()
        .is_some_and(|matrix| matrix.status == 401 && matrix.errcode == "M_UNKNOWN_TOKEN")
}

#[cfg(test)]
mod tests {
    use std::sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    };

    use dirac_protocol::Down;
    use serde_json::{Value, json};
    use tokio::sync::mpsc;

    use super::*;
    use crate::{
        Connection,
        account::{
            AccountBackend,
            auth::tests::{signed_in, signed_in_asking, signed_in_recorded},
        },
    };

    const DEACTIVATE: &str = "/_matrix/client/v3/account/deactivate";
    const WHOAMI: &str = "/_matrix/client/v3/account/whoami";
    const PASSWORD: &str = "a password";

    fn ui() -> (Arc<Connection>, mpsc::UnboundedReceiver<Down>) {
        let (sent, received) = mpsc::unbounded_channel();
        let conn = Connection::new(Arc::new(move |down| {
            let _ = sent.send(down);
        }));
        (conn, received)
    }

    fn password_asked() -> (u16, Value) {
        (
            401,
            json!({
                "flows": [{ "stages": ["m.login.password"] }],
                "params": {},
                "session": "s",
            }),
        )
    }

    fn token_unknown() -> (u16, Value) {
        (
            401,
            json!({ "errcode": "M_UNKNOWN_TOKEN", "error": "Unknown access token" }),
        )
    }

    /// The homeserver asks for the password first, then answers the
    /// request that carries it with `then`.
    fn with_password(
        then: impl Fn() -> (u16, Value) + Send + Sync + 'static,
    ) -> impl Fn(&crate::account::fake::Received) -> Option<(u16, Value)> + Send + Sync + 'static
    {
        move |received| {
            (received.path == DEACTIVATE).then(|| {
                if received.body.get("auth").is_none() {
                    password_asked()
                } else {
                    then()
                }
            })
        }
    }

    /// Deletes the account of `signed_in` as the UI does, answering the
    /// password when asked.
    async fn delete(account: &AccountBackend, active: &Arc<Active>) -> Result<Deactivated> {
        let (conn, mut received) = ui();
        let asker = Asker::new(conn.clone(), 1);
        let answering = async {
            while let Some(down) = received.recv().await {
                if let Down::Ask { id, .. } = down {
                    conn.answer(
                        id,
                        json!({ "stage": "m.login.password", "password": PASSWORD }),
                    );
                }
            }
        };
        let bound = Bound::Session(Arc::downgrade(active));
        tokio::select! {
            outcome = account.inner.delete_account(&bound, DeactivateParams { erase: true }, &asker) => outcome,
            () = answering => unreachable!("the questions ended first"),
        }
    }

    /// Whether anything of the account is left on this device.
    async fn left_on_device(account: &AccountBackend) -> bool {
        let host = account.inner.host.as_ref();
        matches!(host.load("session/slot").await, Ok(Some(_)))
            || matches!(host.load("unended/slot").await, Ok(Some(_)))
            || matches!(*account.inner.phase.borrow(), Phase::Active(_))
    }

    /// Confirmed with the password, the account is closed, and goes from
    /// this device before the command answers: recorded first, without a
    /// logout and without anything kept to end later.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_account_is_closed_and_removed_once_the_user_confirmed() {
        let bodies = Arc::new(Mutex::new(Vec::<Value>::new()));
        let seen = bodies.clone();
        let (account, active, dir, log, claims) = signed_in_recorded(
            |_| None,
            move |received| {
                (received.path == DEACTIVATE).then(|| {
                    seen.lock().unwrap().push(received.body.clone());
                    if received.body.get("auth").is_none() {
                        password_asked()
                    } else {
                        (200, json!({ "id_server_unbind_result": "no-support" }))
                    }
                })
            },
        )
        .await;
        let closed = delete(&account, &active).await.unwrap();
        drop(active);
        assert_eq!(
            closed,
            Deactivated::Closed {
                recorded: true,
                removed: true,
                error: None
            }
        );
        // The deletion was recorded before anything was sent, and its
        // removal before anything was deleted.
        let asked = claims.asked();
        let at = |what: &str| asked.iter().position(|line| line == what);
        assert!(
            at("deletion slot asked") < at("cleanup slot Deleted"),
            "{asked:?}"
        );
        assert!(at("deletion slot asked").is_some(), "{asked:?}");
        {
            let bodies = bodies.lock().unwrap();
            assert_eq!(bodies.len(), 2);
            assert_eq!(bodies[0]["erase"], json!(true));
            assert_eq!(bodies[1]["erase"], json!(true));
            assert_eq!(bodies[1]["auth"]["type"], json!("m.login.password"));
            assert_eq!(bodies[1]["auth"]["password"], json!(PASSWORD));
            assert_eq!(bodies[1]["auth"]["session"], json!("s"));
            assert_eq!(
                bodies[1]["auth"]["identifier"]["user"],
                json!("@me:example.org")
            );
        }
        let cleanup = crate::account::stored_cleanup(account.inner.host.as_ref(), "slot")
            .await
            .unwrap()
            .expect("the removal is recorded");
        assert_eq!(cleanup.op, CleanupOp::Deleted);
        assert_eq!(cleanup.ends, Ends::Removed);
        assert!(!left_on_device(&account).await);
        let logged = log.lock().unwrap().clone();
        assert!(
            !logged.iter().any(|line| line.contains("/logout")),
            "{logged:?}"
        );
        assert_eq!(account.inner.deletion_check().await, DeletionLook::Deleted);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_user_who_gives_up_leaves_the_account_open() {
        let (account, active, dir, log) =
            signed_in(|received| (received.path == DEACTIVATE).then(password_asked)).await;
        let (conn, mut received) = ui();
        let asker = Asker::new(conn.clone(), 1);
        let answering = async {
            match received.recv().await {
                Some(Down::Ask { id, .. }) => conn.answer(id, Value::Null),
                other => panic!("expected a question, got {other:?}"),
            }
        };
        let bound = Bound::Session(Arc::downgrade(&active));
        let (closed, ()) = tokio::join!(
            account
                .inner
                .delete_account(&bound, DeactivateParams::default(), &asker),
            answering
        );
        assert_eq!(closed.unwrap_err().code, ErrorCode::Cancelled);
        let sent = log
            .lock()
            .unwrap()
            .iter()
            .filter(|line| line.contains(DEACTIVATE))
            .count();
        assert_eq!(sent, 1);
        assert!(left_on_device(&account).await);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A Matrix error that refuses the request, with the session working
    /// right after, is shown as the homeserver's refusal and nothing more:
    /// nothing is deleted on this device, and the record stays for a later
    /// look (`settle_deletion`), never removed by the refusal itself.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_refusal_is_shown_as_such_and_deletes_nothing() {
        let current = Arc::new(Mutex::new((403u16, "M_FORBIDDEN")));
        let reply = current.clone();
        let (account, active, dir, _log, claims) = signed_in_recorded(
            |_| None,
            move |received| match received.path.as_str() {
                DEACTIVATE if received.body.get("auth").is_none() => Some(password_asked()),
                DEACTIVATE => {
                    let (status, errcode) = *reply.lock().unwrap();
                    Some((status, json!({ "errcode": errcode, "error": "No" })))
                }
                WHOAMI => Some((
                    200,
                    json!({ "user_id": "@me:example.org", "device_id": "DEVICE" }),
                )),
                _ => None,
            },
        )
        .await;
        for (status, errcode) in [(403, "M_FORBIDDEN"), (400, "M_BAD_JSON")] {
            *current.lock().unwrap() = (status, errcode);
            let before = claims.asked().len();
            let outcome = delete(&account, &active).await.unwrap();
            assert!(
                claims.asked()[before..].contains(&"deletion slot refused".to_owned()),
                "{errcode}"
            );
            assert!(
                matches!(&outcome, Deactivated::Refused { reason } if reason.contains("No")),
                "{errcode}: {outcome:?}"
            );
            assert!(left_on_device(&account).await, "{errcode}");
            assert!(
                crate::account::stored_cleanup(account.inner.host.as_ref(), "slot")
                    .await
                    .unwrap()
                    .is_none()
            );
        }
        drop(active);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    /// Every record is settled by a look long enough after its attempt
    /// ended that finds the session working: a lost answer after ten
    /// minutes, the provider's page after a day, a request the app stopped
    /// in counted from the start after it. A session that does not work,
    /// or another sign-in's record, keeps it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn every_record_is_settled_by_a_later_look_at_a_working_session() {
        let ended = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let gone = ended.clone();
        let (account, active, dir, _log, claims) = signed_in_recorded(
            |_| None,
            move |received| {
                (received.path == WHOAMI).then(|| {
                    if gone.load(std::sync::atomic::Ordering::SeqCst) {
                        (
                            401,
                            json!({ "errcode": "M_UNKNOWN_TOKEN", "error": "gone" }),
                        )
                    } else {
                        (
                            200,
                            json!({ "user_id": "@me:example.org", "device_id": "DEVICE" }),
                        )
                    }
                })
            },
        )
        .await;
        // Wait for the sign-in's own settle_deletion look before writing the
        // registry directly through store_deletion.
        let _ = active
            .deletion_look_done
            .subscribe()
            .wait_for(|&done| done)
            .await;
        let host = account.inner.host.clone();
        let record = |sign_in: &str, how, ended_at| crate::app::Deletion {
            sign_in: sign_in.to_owned(),
            how,
            ended_at,
            earlier: None,
        };
        let store = |deletion| {
            let host = host.clone();
            async move {
                crate::app::store_deletion(host.as_ref(), "slot", deletion)
                    .await
                    .unwrap()
            }
        };
        let stored = || {
            let host = host.clone();
            async move {
                super::super::stored_deletion(host.as_ref(), "slot")
                    .await
                    .unwrap()
            }
        };
        let settle = || {
            settle_deletion(
                host.clone(),
                "slot".to_owned(),
                claims.clone(),
                active.clone(),
            )
        };
        let minutes = |n: u64| now_ms() - n * 60 * 1000;
        let sign_in = active.sign_in.clone();

        // An answer lost eleven minutes ago, the session working: gone.
        store(Some(record(&sign_in, DeletionHow::App, Some(minutes(11))))).await;
        tokio::time::timeout(Duration::from_secs(20), settle())
            .await
            .expect("looked at once");
        assert_eq!(stored().await, None);
        assert!(claims.asked().contains(&"deletion slot settled".to_owned()));

        // Another sign-in's record stays.
        let other = record("another", DeletionHow::App, Some(minutes(11)));
        store(Some(other.clone())).await;
        settle().await;
        assert_eq!(stored().await, Some(other));

        // The provider's page two hours ago: somebody may still be on it.
        let page = record(&sign_in, DeletionHow::Page, Some(minutes(120)));
        store(Some(page.clone())).await;
        assert!(
            tokio::time::timeout(Duration::from_millis(200), settle())
                .await
                .is_err()
        );
        assert_eq!(stored().await, Some(page));
        // A day and more ago: gone.
        store(Some(record(
            &sign_in,
            DeletionHow::Page,
            Some(minutes(24 * 60 + 1)),
        )))
        .await;
        settle().await;
        assert_eq!(stored().await, None);

        // A request the app stopped in waits from this start on.
        store(Some(record(&sign_in, DeletionHow::App, None))).await;
        let started = now_ms();
        assert!(
            tokio::time::timeout(Duration::from_millis(200), settle())
                .await
                .is_err()
        );
        let waiting = stored().await.unwrap();
        assert!(
            waiting.ended_at.is_some_and(|at| at >= started),
            "{waiting:?}"
        );

        // A session that does not work keeps the record.
        let lost = record(&sign_in, DeletionHow::App, Some(minutes(11)));
        store(Some(lost.clone())).await;
        ended.store(true, std::sync::atomic::Ordering::SeqCst);
        settle().await;
        assert_eq!(stored().await, Some(lost));
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A homeserver whose accounts a provider manages has no such request
    /// (Synapse with Matrix Authentication Service): nothing is asked, and
    /// the account is closed on the provider's page instead.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_homeserver_without_the_request_sends_the_user_to_the_provider() {
        for status in [404, 405] {
            let (account, active, dir, _log) = signed_in(move |received| {
                (received.path == DEACTIVATE).then(|| {
                    (
                        status,
                        json!({ "errcode": "M_UNRECOGNIZED", "error": "Unrecognized request" }),
                    )
                })
            })
            .await;
            let (conn, mut received) = ui();
            let asker = Asker::new(conn.clone(), 1);
            let bound = Bound::Session(Arc::downgrade(&active));
            let outcome = account
                .inner
                .delete_account(&bound, DeactivateParams { erase: true }, &asker)
                .await
                .unwrap();
            assert_eq!(outcome, Deactivated::NotOffered);
            assert!(received.try_recv().is_err(), "the user was asked something");
            let _ = std::fs::remove_dir_all(dir);
        }
    }

    /// What is no answer of the homeserver's own to the request says
    /// nothing: an answer lost on the way back (after the homeserver closed
    /// the account) or on the way there, the session unknown (as to a
    /// second sending after the account was closed), a gateway's 502 or
    /// 504, a server error, a success whose body is not the endpoint's. The outcome is
    /// not known, with what a look at the session found then, and nothing
    /// is deleted on this device.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn what_is_no_answer_of_the_homeserver_is_not_known() {
        let answers: [(u16, Value, bool); 7] = [
            (0, Value::Null, true),
            // The browser's own second sending of a request whose answer
            // was lost, after the account was closed.
            (
                401,
                json!({ "errcode": "M_UNKNOWN_TOKEN", "error": "Unknown access token" }),
                true,
            ),
            (0, Value::Null, false),
            (502, json!("<html>Bad Gateway</html>"), false),
            (504, json!({}), true),
            (
                500,
                json!({ "errcode": "M_UNKNOWN", "error": "Internal server error" }),
                true,
            ),
            (200, json!({ "unexpected": true }), true),
        ];
        let current = Arc::new(Mutex::new((0u16, Value::Null, false)));
        let closed = Arc::new(AtomicBool::new(false));
        let reply = current.clone();
        let gone = closed.clone();
        let (account, active, dir, _log) = signed_in(move |received| {
            if received.path == DEACTIVATE {
                if received.body.get("auth").is_none() {
                    return Some(password_asked());
                }
                let (status, body, done) = reply.lock().unwrap().clone();
                gone.store(done, Ordering::SeqCst);
                return Some((status, body));
            }
            (received.path == WHOAMI).then(|| {
                if gone.load(Ordering::SeqCst) {
                    token_unknown()
                } else {
                    (
                        200,
                        json!({ "user_id": "@me:example.org", "device_id": "DEVICE" }),
                    )
                }
            })
        })
        .await;
        for (status, body, done) in answers {
            closed.store(false, Ordering::SeqCst);
            *current.lock().unwrap() = (status, body, done);
            let outcome = delete(&account, &active).await.unwrap();
            let look = if done {
                DeletionLook::SessionEnded
            } else {
                DeletionLook::Open
            };
            assert_eq!(outcome, Deactivated::Unknown { look }, "{status}");
            assert!(left_on_device(&account).await, "{status}");
        }
        drop(active);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    /// An access token that expired as the request went is refused with it:
    /// the token is renewed, and the request is not sent again with the
    /// password. Nothing was deleted, and the session goes on.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_expired_token_sends_the_password_once_and_deletes_nothing() {
        let with_password = Arc::new(AtomicUsize::new(0));
        let counted = with_password.clone();
        let (account, active, dir, log) = signed_in_asking(
            |received| {
                (received.method == "POST" && received.path == "/_matrix/client/v3/login").then(
                    || {
                        (
                            200,
                            json!({
                                "user_id": "@me:example.org",
                                "access_token": "token",
                                "refresh_token": "refresh",
                                "expires_in_ms": 600000,
                                "device_id": "DEVICE",
                            }),
                        )
                    },
                )
            },
            move |received| match received.path.as_str() {
                DEACTIVATE if received.body.get("auth").is_none() => Some(password_asked()),
                DEACTIVATE => {
                    counted.fetch_add(1, Ordering::SeqCst);
                    Some((
                        401,
                        json!({
                            "errcode": "M_UNKNOWN_TOKEN",
                            "error": "expired",
                            "soft_logout": true,
                        }),
                    ))
                }
                "/_matrix/client/v3/refresh" => Some((
                    200,
                    json!({
                        "access_token": "token-renewed",
                        "refresh_token": "refresh-renewed",
                        "expires_in_ms": 600000,
                    }),
                )),
                WHOAMI => Some((
                    200,
                    json!({ "user_id": "@me:example.org", "device_id": "DEVICE" }),
                )),
                _ => None,
            },
        )
        .await;
        let outcome = delete(&account, &active).await.unwrap();
        assert!(
            matches!(outcome, Deactivated::Refused { .. }),
            "{outcome:?}"
        );
        assert_eq!(
            with_password.load(Ordering::SeqCst),
            1,
            "{:?}",
            log.lock().unwrap()
        );
        assert!(left_on_device(&account).await);
        assert_eq!(account.inner.deletion_check().await, DeletionLook::Open);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A token the homeserver no longer knows, whose renewal it refuses too,
    /// is what a closed account leaves: whether this request closed it is
    /// not known. The password went once, and nothing is deleted here.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_session_gone_with_its_renewal_is_not_known() {
        let with_password = Arc::new(AtomicUsize::new(0));
        let counted = with_password.clone();
        let (account, active, dir, log) = signed_in_asking(
            |received| {
                (received.method == "POST" && received.path == "/_matrix/client/v3/login").then(
                    || {
                        (
                            200,
                            json!({
                                "user_id": "@me:example.org",
                                "access_token": "token",
                                "refresh_token": "refresh",
                                "expires_in_ms": 600000,
                                "device_id": "DEVICE",
                            }),
                        )
                    },
                )
            },
            move |received| match received.path.as_str() {
                DEACTIVATE if received.body.get("auth").is_none() => Some(password_asked()),
                DEACTIVATE => {
                    counted.fetch_add(1, Ordering::SeqCst);
                    Some(token_unknown())
                }
                "/_matrix/client/v3/refresh" | WHOAMI => Some(token_unknown()),
                _ => None,
            },
        )
        .await;
        let outcome = delete(&account, &active).await.unwrap();
        assert_eq!(
            outcome,
            Deactivated::Unknown {
                look: DeletionLook::SessionEnded
            }
        );
        assert_eq!(
            with_password.load(Ordering::SeqCst),
            1,
            "{:?}",
            log.lock().unwrap()
        );
        assert!(left_on_device(&account).await);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// One deletion of an account at a time: another, from any tab, is told
    /// that one is under way, and a look says so too.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_second_deletion_meanwhile_is_refused() {
        let (account, active, dir, _log) =
            signed_in(|received| (received.path == DEACTIVATE).then(password_asked)).await;
        let (conn, mut received) = ui();
        let asker = Asker::new(conn.clone(), 1);
        let bound = Bound::Session(Arc::downgrade(&active));
        let first = account
            .inner
            .delete_account(&bound, DeactivateParams { erase: true }, &asker);
        let meanwhile = async {
            let Some(Down::Ask { id, .. }) = received.recv().await else {
                panic!("expected a question");
            };
            let (other, _questions) = ui();
            let second = account
                .inner
                .delete_account(&bound, DeactivateParams::default(), &Asker::new(other, 2))
                .await
                .unwrap_err();
            assert_eq!(second.code, ErrorCode::Conflict);
            assert_eq!(account.inner.deletion_check().await, DeletionLook::UnderWay);
            conn.answer(id, Value::Null);
        };
        let (first, ()) = tokio::join!(first, meanwhile);
        assert_eq!(first.unwrap_err().code, ErrorCode::Cancelled);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A refusal is the homeserver's word that nothing was done only when the
    /// session works right after, as this user and device: a request sent
    /// again (by a browser, after a broken connection) is refused by a
    /// homeserver that closed the account on the first one. An account
    /// deactivated already, a rate limit, and a look that names someone else
    /// never prove anything.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_refusal_without_the_session_working_after_it_is_not_known() {
        let me = json!({ "user_id": "@me:example.org", "device_id": "DEVICE" });
        let cases: [(u16, &str, Value, DeletionLook); 7] = [
            (403, "M_FORBIDDEN", Value::Null, DeletionLook::SessionEnded),
            (
                403,
                "M_USER_DEACTIVATED",
                Value::Null,
                DeletionLook::SessionEnded,
            ),
            (
                429,
                "M_LIMIT_EXCEEDED",
                Value::Null,
                DeletionLook::SessionEnded,
            ),
            (403, "M_USER_DEACTIVATED", me.clone(), DeletionLook::Open),
            (429, "M_LIMIT_EXCEEDED", me.clone(), DeletionLook::Open),
            (
                403,
                "M_FORBIDDEN",
                json!({ "user_id": "@me:example.org", "device_id": "OTHER" }),
                DeletionLook::Unreachable,
            ),
            (
                403,
                "M_FORBIDDEN",
                json!({ "user_id": "@me:example.org" }),
                DeletionLook::Unreachable,
            ),
        ];
        let current = Arc::new(Mutex::new((403u16, "M_FORBIDDEN", Value::Null)));
        let reply = current.clone();
        let (account, active, dir, _log, claims) = signed_in_recorded(
            |_| None,
            move |received| match received.path.as_str() {
                DEACTIVATE if received.body.get("auth").is_none() => Some(password_asked()),
                DEACTIVATE => {
                    let (status, errcode, _) = reply.lock().unwrap().clone();
                    Some((status, json!({ "errcode": errcode, "error": "No" })))
                }
                WHOAMI => {
                    let (_, _, whoami) = reply.lock().unwrap().clone();
                    if whoami.is_null() {
                        Some(token_unknown())
                    } else {
                        Some((200, whoami))
                    }
                }
                _ => None,
            },
        )
        .await;
        for (status, errcode, whoami, look) in cases {
            *current.lock().unwrap() = (status, errcode, whoami);
            let before = claims.asked().len();
            let outcome = delete(&account, &active).await.unwrap();
            assert_eq!(outcome, Deactivated::Unknown { look }, "{errcode} {look:?}");
            let asked = claims.asked()[before..].to_vec();
            assert!(
                asked.contains(&"deletion slot not known".to_owned()),
                "{asked:?}"
            );
            assert!(
                !asked.contains(&"deletion slot refused".to_owned()),
                "{asked:?}"
            );
            assert!(left_on_device(&account).await);
        }
        drop(active);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A redirect is never a refusal: neither one the request meets nor one
    /// the renewal of its token meets. The password is not sent on.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_redirect_on_the_request_or_its_renewal_is_not_known() {
        let elsewhere =
            json!({ "__location": "http://127.0.0.2:9/_matrix/client/v3/account/deactivate" });
        for on_refresh in [false, true] {
            let elsewhere = elsewhere.clone();
            let (account, active, dir, log, _claims) = signed_in_recorded(
                |received| {
                    (received.method == "POST" && received.path == "/_matrix/client/v3/login")
                        .then(|| {
                            (
                                200,
                                json!({
                                    "user_id": "@me:example.org",
                                    "access_token": "token",
                                    "refresh_token": "refresh",
                                    "expires_in_ms": 600000,
                                    "device_id": "DEVICE",
                                }),
                            )
                        })
                },
                move |received| match received.path.as_str() {
                    DEACTIVATE if received.body.get("auth").is_none() => Some(password_asked()),
                    DEACTIVATE if on_refresh => Some((
                        401,
                        json!({ "errcode": "M_UNKNOWN_TOKEN", "error": "expired", "soft_logout": true }),
                    )),
                    DEACTIVATE => Some((307, elsewhere.clone())),
                    "/_matrix/client/v3/refresh" => Some((307, elsewhere.clone())),
                    WHOAMI => Some((200, json!({ "user_id": "@me:example.org", "device_id": "DEVICE" }))),
                    _ => None,
                },
            )
            .await;
            let outcome = delete(&account, &active).await;
            assert!(
                matches!(outcome, Ok(Deactivated::Unknown { .. })),
                "on the refresh: {on_refresh}: {outcome:?} {:?}",
                log.lock().unwrap()
            );
            assert!(left_on_device(&account).await);
            let _ = std::fs::remove_dir_all(dir);
        }
    }

    /// The homeserver deleted the account, and its removal cannot be
    /// recorded: the answer says so, nothing is deleted or logged out, and
    /// `account.finishDeletion` finishes it once the registry takes it,
    /// again without a logout and without keeping the session to end.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_confirmed_deletion_that_cannot_be_recorded_is_finished_by_a_new_try() {
        let (account, active, dir, log, claims) = signed_in_recorded(
            |_| None,
            with_password(|| (200, json!({ "id_server_unbind_result": "no-support" }))),
        )
        .await;
        claims.refuse_cleanups(true);
        let closed = delete(&account, &active).await.unwrap();
        drop(active);
        assert!(
            matches!(
                closed,
                Deactivated::Closed {
                    recorded: false,
                    removed: false,
                    ..
                }
            ),
            "{closed:?}"
        );
        assert!(
            claims
                .asked()
                .contains(&"deletion slot confirmed".to_owned())
        );
        assert!(
            left_on_device(&account).await,
            "nothing goes before it is recorded"
        );
        assert_eq!(account.inner.deletion_check().await, DeletionLook::Deleted);
        // Still refused: the same answer, as often as asked.
        let again = account.inner.finish_deletion().await.unwrap();
        assert!(
            matches!(
                again,
                Deactivated::Closed {
                    recorded: false,
                    ..
                }
            ),
            "{again:?}"
        );

        claims.refuse_cleanups(false);
        let finished = account.inner.finish_deletion().await.unwrap();
        assert_eq!(
            finished,
            Deactivated::Closed {
                recorded: true,
                removed: true,
                error: None
            }
        );
        assert!(!left_on_device(&account).await);
        let logged = log.lock().unwrap().clone();
        assert!(
            !logged.iter().any(|line| line.contains("/logout")),
            "{logged:?}"
        );
        // Nothing waits any more.
        assert_eq!(
            account.inner.finish_deletion().await.unwrap_err().code,
            ErrorCode::NotFound
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A deletion that cannot be recorded first is not sent: no record, no
    /// request. One given up when asked was answered with a question, and
    /// its record goes.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn no_record_no_request() {
        let (account, active, dir, log, claims) = signed_in_recorded(
            |_| None,
            |received| (received.path == DEACTIVATE).then(password_asked),
        )
        .await;
        claims.refuse_deletions(true);
        let error = delete(&account, &active).await.unwrap_err();
        assert!(
            error.message.starts_with("recording the deletion"),
            "{error:?}"
        );
        let sent = || {
            log.lock()
                .unwrap()
                .iter()
                .filter(|line| line.contains(DEACTIVATE))
                .count()
        };
        assert_eq!(sent(), 0);

        claims.refuse_deletions(false);
        let (conn, mut received) = ui();
        let asker = Asker::new(conn.clone(), 1);
        let answering = async {
            if let Some(Down::Ask { id, .. }) = received.recv().await {
                conn.answer(id, Value::Null);
            }
        };
        let bound = Bound::Session(Arc::downgrade(&active));
        let (closed, ()) = tokio::join!(
            account
                .inner
                .delete_account(&bound, DeactivateParams::default(), &asker),
            answering
        );
        assert_eq!(closed.unwrap_err().code, ErrorCode::Cancelled);
        assert_eq!(sent(), 1);
        // Only the homeserver's question was answered: what was recorded
        // before the attempt is what stays.
        assert_eq!(
            claims.asked().last().map(String::as_str),
            Some("deletion slot came to nothing")
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    /// Signing a device out when the access token expires just then: the
    /// token is renewed, and the request goes once more with it (it was
    /// refused before anything was done), not failing the dialog.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_device_removal_met_by_an_expired_token_goes_once_more() {
        const DELETE: &str = "/_matrix/client/v3/delete_devices";
        let sent = Arc::new(AtomicUsize::new(0));
        let counted = sent.clone();
        let (account, active, dir, log) = signed_in_asking(
            |received| {
                (received.method == "POST" && received.path == "/_matrix/client/v3/login").then(
                    || {
                        (
                            200,
                            json!({
                                "user_id": "@me:example.org",
                                "access_token": "token",
                                "refresh_token": "refresh",
                                "expires_in_ms": 600000,
                                "device_id": "DEVICE",
                            }),
                        )
                    },
                )
            },
            move |received| match received.path.as_str() {
                "/_matrix/client/v3/devices" => Some((
                    200,
                    json!({ "devices": [
                        { "device_id": "DEVICE" },
                        { "device_id": "PHONE" },
                    ] }),
                )),
                DELETE if received.body.get("auth").is_none() => Some(password_asked()),
                DELETE if counted.fetch_add(1, Ordering::SeqCst) == 0 => Some((
                    401,
                    json!({ "errcode": "M_UNKNOWN_TOKEN", "error": "expired", "soft_logout": true }),
                )),
                DELETE => Some((200, json!({}))),
                "/_matrix/client/v3/refresh" => Some((
                    200,
                    json!({
                        "access_token": "token-renewed",
                        "refresh_token": "refresh-renewed",
                        "expires_in_ms": 600000,
                    }),
                )),
                _ => None,
            },
        )
        .await;
        let (conn, mut received) = ui();
        let asker = Asker::new(conn.clone(), 1);
        let answering = async {
            while let Some(down) = received.recv().await {
                if let Down::Ask { id, .. } = down {
                    conn.answer(
                        id,
                        json!({ "stage": "m.login.password", "password": PASSWORD }),
                    );
                }
            }
        };
        let removal = active.delete_devices(
            dirac_protocol::devices::DeleteDevicesParams {
                device_ids: vec!["PHONE".to_owned()],
            },
            &asker,
        );
        let outcome = tokio::select! {
            outcome = removal => outcome,
            () = answering => panic!("the UI went"),
        };
        assert!(outcome.is_ok(), "{outcome:?} {:?}", log.lock().unwrap());
        assert_eq!(sent.load(Ordering::SeqCst), 2);
        drop(account);
        let _ = std::fs::remove_dir_all(dir);
    }
}
