//! The app level: the registry of accounts on this device, and the
//! `accounts` stream the switcher reads.
//!
//! The registry only records which accounts exist, in what order and under
//! what label. Each account keeps its own session and reports its summary
//! here; whoever composes the backend (one process on native, a worker per
//! account on the web) creates and removes the accounts themselves.

use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
};

use dirac_protocol::{
    BackendError, ErrorCode, Hello, HelloParams, PROTOCOL_VERSION,
    accounts::{
        AccountPhase, AccountSummary, AppState, Attention, Cleaning, DeletionState, RemoveParams,
        RemoveReason, RetiredSignIn, SessionLeft, UnreadTotals,
    },
    push::SetPushTokenParams,
    session::SyncState,
};
use serde::{Deserialize, Serialize};
use tokio::sync::watch;

use crate::{
    account::Claim,
    conn::Emitter,
    error::{Context, Result},
    host::Host,
    util::{KeyedDiffer, random_id},
};

const REGISTRY_KEY: &str = "registry";

/// The cleanup of one sign-in of a slot: recorded in the slot's registry
/// entry before anything of the sign-in is changed, and replaced, in one
/// commit, by how the slot ends once everything of it is gone. While it is
/// recorded the slot is not signed in on, its session is never activated,
/// and every start goes on with it; each of its steps is safe to repeat.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Cleanup {
    pub op: CleanupOp,
    /// The sign-in it cleans up; None for a slot that never stored one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sign_in: Option<String>,
    /// The stores of that sign-in, as its session named them when this was
    /// recorded (a login's name); None for the slot's own location, of a
    /// session from before each login had stores of its own.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stores: Option<String>,
    pub ends: Ends,
}

/// What started a cleanup.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CleanupOp {
    SignOut,
    Remove,
    /// A login that failed after the homeserver gave it a session.
    FailedLogin,
    /// A login that was never finished, found at the start.
    Prune,
    /// The account its homeserver answered that it deleted
    /// (`account.deactivate`): its session is not ended (the homeserver
    /// ended it), and nothing of it is kept to end later.
    Deleted,
}

/// A deletion of the account on its homeserver, asked for with one sign-in
/// of the slot: written before the request goes out (or the provider's page
/// opens), so that whatever stops the app meanwhile, the next start knows
/// that the outcome is not known. It belongs to that sign-in only: it goes
/// with the sign-in (a sign-out, a removal, a replacement), and a
/// confirmation answered to it changes nothing of a later sign-in of the
/// slot. An attempt that came to nothing (only the homeserver's questions
/// were answered, or the page did not open) leaves the record as it was
/// before it. Every other record waits for a look at the same session some
/// time after its attempt ended (`ended_at`): one that finds the session
/// working takes the record away without a word (`Settled`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Deletion {
    pub sign_in: String,
    pub how: DeletionHow,
    /// When the attempt ended (milliseconds since the Unix epoch): the
    /// homeserver's refusal, a request whose answer got lost, the provider's
    /// page opened, or, for a request the app stopped in, the start after
    /// it. None while a request is under way. A refusal can be the answer
    /// to the same request sent again while the first one was still being
    /// carried out, a lost answer may have been a deletion, and somebody may
    /// still be on the provider's page: the record goes only when a look
    /// that long after (`Deletion::settles_after`) finds the session working.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<u64>,
    /// The record of the earlier attempts of the same sign-in, while this
    /// one is under way: what stays if it comes to nothing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub earlier: Option<Box<Deletion>>,
}

impl Deletion {
    /// How long after `ended_at` a look at the session settles the record:
    /// longer than a homeserver may take to carry out a request sent before
    /// the answer, and for the provider's page, the day somebody may still
    /// spend on it.
    pub fn settles_after(&self) -> u64 {
        match self.how {
            DeletionHow::App => 10 * 60 * 1000,
            DeletionHow::Page => 24 * 60 * 60 * 1000,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DeletionHow {
    /// Dirac asked the homeserver (`account.deactivate`).
    App,
    /// The provider's page that deletes accounts was opened.
    Page,
}

/// A change to the deletion of a slot's sign-in (`Claims::deletion`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "camelCase")]
pub enum DeletionChange {
    /// Recorded before the request goes out, and under way in this run.
    Asked { sign_in: String, how: DeletionHow },
    /// The request ended at `at` without an answer that says what
    /// happened: the record stays until a later look (`Settled`).
    NotKnown { sign_in: String, at: u64 },
    /// A start at `at` found the record of a request the app stopped in
    /// (no `ended_at`): it waits for its look from then on. Changes nothing
    /// while an attempt is under way.
    Waits { sign_in: String, at: u64 },
    /// The attempt came to nothing: only the homeserver's questions were
    /// answered (a wrong password, a step the user canceled), the
    /// homeserver has no such request, or the provider's page did not
    /// open. The record is what it was before the attempt.
    CameToNothing { sign_in: String },
    /// The homeserver refused it with an error of its own, and the session
    /// worked right after (at `at`, milliseconds since the Unix epoch): the
    /// record stays until a later look (`Settled`).
    Refused { sign_in: String, at: u64 },
    /// A look long enough after the attempt that ended at `ended_at` found
    /// the session working: the record goes, if it is still that one (an
    /// attempt under way again has none).
    Settled { sign_in: String, ended_at: u64 },
    /// The homeserver answered that it deleted the account, and its removal
    /// from this device could not be recorded: kept in this run only, for
    /// `account.finishDeletion` to try again.
    Confirmed { sign_in: String },
}

/// How the slot ends once its cleanup is done.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Ends {
    /// A blank login again.
    Freed,
    /// Gone from the registry.
    Removed,
}

/// The cleanup the stored registry records for `slot`, read from storage
/// (which a browser's account workers share with the hub that writes it):
/// what a start reads before it uses the slot's session. Fails when the
/// registry cannot be read, and the caller then does not use the session.
pub async fn stored_cleanup(host: &dyn Host, slot: &str) -> Result<Option<Cleanup>> {
    let Some(json) = host
        .load(REGISTRY_KEY)
        .await
        .context("reading the account registry")?
    else {
        return Ok(None);
    };
    let registry: Registry = serde_json::from_str(&json).context("reading the account registry")?;
    Ok(registry
        .accounts
        .into_iter()
        .find(|e| e.slot == slot)
        .and_then(|e| e.cleanup.or(e.removing.then_some(Cleanup::removal()))))
}

/// The deletion the stored registry records for `slot`.
pub async fn stored_deletion(host: &dyn Host, slot: &str) -> Result<Option<Deletion>> {
    let Some(json) = host
        .load(REGISTRY_KEY)
        .await
        .context("reading the account registry")?
    else {
        return Ok(None);
    };
    let registry: Registry = serde_json::from_str(&json).context("reading the account registry")?;
    Ok(registry
        .accounts
        .into_iter()
        .find(|e| e.slot == slot)
        .and_then(|e| e.deletion))
}

/// Stores `cleanup` as the one the registry records for `slot`, for tests
/// whose accounts have no registry of their own.
#[cfg(test)]
pub(crate) async fn store_cleanup(
    host: &dyn Host,
    slot: &str,
    cleanup: Option<Cleanup>,
) -> Result<()> {
    let mut registry: Registry = match host.load(REGISTRY_KEY).await.context("reading")? {
        Some(json) => serde_json::from_str(&json).context("reading")?,
        None => Registry::default(),
    };
    match registry.accounts.iter_mut().find(|e| e.slot == slot) {
        Some(entry) => entry.cleanup = cleanup,
        None => {
            let mut entry = Entry::new(slot.to_owned());
            entry.cleanup = cleanup;
            registry.accounts.push(entry);
        }
    }
    let json = serde_json::to_string(&registry).context("storing")?;
    host.save(REGISTRY_KEY, &json).await.context("storing")
}

/// Milliseconds since the Unix epoch.
use crate::util::now_ms;

/// Stores `deletion` as the record the registry keeps for `slot`, for tests
/// whose accounts have no registry of their own.
#[cfg(test)]
pub(crate) async fn store_deletion(
    host: &dyn Host,
    slot: &str,
    deletion: Option<Deletion>,
) -> Result<()> {
    let mut registry: Registry = match host.load(REGISTRY_KEY).await.context("reading")? {
        Some(json) => serde_json::from_str(&json).context("reading")?,
        None => Registry::default(),
    };
    match registry.accounts.iter_mut().find(|e| e.slot == slot) {
        Some(entry) => entry.deletion = deletion,
        None => {
            let mut entry = Entry::new(slot.to_owned());
            entry.deletion = deletion;
            registry.accounts.push(entry);
        }
    }
    let json = serde_json::to_string(&registry).context("storing")?;
    host.save(REGISTRY_KEY, &json).await.context("storing")
}

impl Cleanup {
    /// The removal of a whole slot, whatever sign-in it holds.
    pub fn removal() -> Self {
        Self {
            op: CleanupOp::Remove,
            sign_in: None,
            stores: None,
            ends: Ends::Removed,
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
struct Registry {
    /// In switcher order.
    accounts: Vec<Entry>,
    last_active: Option<String>,
    /// Removed accounts whose session the homeserver could not be told had
    /// ended, by slot (see `account::end_unended`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    unended: Vec<String>,
    /// Sessions left by removals finished at the start, until the UI told
    /// the user (see `note_session_left`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    sessions_left: Vec<SessionLeft>,
    /// Every slot this registry listed, from when it was made (or, for one
    /// made before this was kept, first read) until a sweep finds nothing
    /// of it left once it is gone: what proves that something stored under
    /// a slot's name is Dirac's to delete (`unlisted_known`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    known_slots: Vec<String>,
    /// This device's push token (`push.setToken`), which every account's
    /// pusher carries.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    push: Option<SetPushTokenParams>,
    /// Sign-ins whose stores were removed, for the page to delete what it
    /// kept of them (`AppState::retired`), until it says it did.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    retired: Vec<RetiredSignIn>,
}

/// A registry commit authorizing a replacement of one exact sign-in.
/// The source is still staged and its cleanup is fenced until the target
/// has taken ownership of the session.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Takeover {
    pub slot: String,
    pub source: String,
    pub user_id: String,
    pub previous_sign_in: Option<String>,
    /// The registry can still name recent stores if startup could not read
    /// the previous session to report it.
    pub previous_generation: Option<String>,
    pub sign_in: String,
}

pub(crate) async fn stored_takeover(host: &dyn Host, slot: &str) -> Result<Option<Takeover>> {
    let registry = host
        .load(REGISTRY_KEY)
        .await
        .context("reading the account registry")?
        .map(|json| serde_json::from_str::<Registry>(&json).context("reading the account registry"))
        .transpose()?;
    Ok(registry.and_then(|registry| {
        registry
            .accounts
            .into_iter()
            .find(|entry| entry.slot == slot)
            .and_then(|entry| entry.takeover)
    }))
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
struct Entry {
    slot: String,
    /// Absent until the account has logged in.
    user_id: Option<String>,
    label: Option<String>,
    /// The login that claimed `user_id`: only it can give the claim up
    /// again while it is under way (see `release`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    attempt: Option<String>,
    /// A second account of the same user, from a registry written before
    /// an MXID could name one account only. It keeps its stores and is shown
    /// signed out until the user removes it; it does not start.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    stranded: Option<String>,
    /// A cleanup under way: the entry stays as it is until what the device
    /// stored for the sign-in is gone, and a cleanup that stopped part way
    /// (the process ended, a deletion failed) is finished, never undone.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    cleanup: Option<Cleanup>,
    /// A removal recorded by a build from before `cleanup`: read as one.
    #[serde(default, skip_serializing)]
    removing: bool,
    /// The token of the sign-in attempt this blank login was begun for
    /// (`accounts.beginLogin`): a removal for `abandonedLogin` must name it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    attempt_token: Option<String>,
    /// The recovery target of this blank login.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    resume: Option<dirac_protocol::accounts::ResumeLogin>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    takeover: Option<Takeover>,
    /// A deletion of the account asked for with the slot's sign-in whose
    /// outcome is not known to be a refusal (see `Deletion`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    deletion: Option<Deletion>,
}

impl Entry {
    fn new(slot: String) -> Self {
        Self {
            slot,
            user_id: None,
            label: None,
            attempt: None,
            stranded: None,
            cleanup: None,
            removing: false,
            attempt_token: None,
            resume: None,
            takeover: None,
            deletion: None,
        }
    }

    /// Whether the slot still runs `sign_in`: the sign-in a login or a
    /// replacement last gave it, and no other one being cleaned up.
    fn runs(&self, sign_in: &str) -> bool {
        self.user_id.is_some()
            && self.takeover.is_none()
            && self
                .attempt
                .as_deref()
                .is_none_or(|attempt| attempt == sign_in)
            && self
                .cleanup
                .as_ref()
                .is_none_or(|cleanup| cleanup.sign_in.as_deref().is_none_or(|c| c == sign_in))
    }

    /// Forgets a deletion that is not of `sign_in`, the slot's sign-in now.
    fn keep_deletion_of(&mut self, sign_in: Option<&str>) {
        if self
            .deletion
            .as_ref()
            .is_some_and(|deletion| Some(deletion.sign_in.as_str()) != sign_in)
        {
            self.deletion = None;
        }
    }

    /// Whether the slot is being removed.
    fn removed(&self) -> bool {
        self.cleanup
            .as_ref()
            .is_some_and(|c| c.ends == Ends::Removed)
    }

    fn can_resume(&self, target: &dirac_protocol::accounts::ResumeLogin, seen: &Seen) -> bool {
        self.slot == target.slot
            && self.user_id.is_some()
            && self.cleanup.is_none()
            && self.stranded.is_none()
            && self.takeover.is_none()
            && !seen.removing.contains(&self.slot)
            && seen.summaries.get(&self.slot).is_some_and(|summary| {
                summary.sign_in == target.sign_in
                    && matches!(
                        summary.attention,
                        Some(Attention::LoggedOut | Attention::SoftLogout | Attention::StartFailed)
                    )
            })
    }

    /// The account as the switcher shows it, from what it last reported or,
    /// before it has, from the registry alone. The registry decides the
    /// key, the label and the position.
    ///
    /// A cleanup the registry records is merged last: an account's report
    /// can neither hide one nor make one up. One that is not `running`
    /// stopped part way, and shows so.
    fn listed(
        &self,
        order: usize,
        reported: Option<&AccountSummary>,
        running: bool,
    ) -> AccountSummary {
        let mut summary = reported.cloned().unwrap_or_else(|| AccountSummary {
            account: String::new(),
            slot: self.slot.clone(),
            sign_in: None,
            phase: if self.stranded.is_some() || self.cleanup.is_some() {
                AccountPhase::Failed
            } else if self.user_id.is_some() {
                AccountPhase::Restoring
            } else {
                AccountPhase::Pending
            },
            user_id: self.user_id.clone().or_else(|| self.stranded.clone()),
            device_id: None,
            homeserver: None,
            display_name: None,
            avatar_url: None,
            label: None,
            order: 0,
            sync: SyncState::Idle,
            unread: UnreadTotals::default(),
            attention: if self.cleanup.is_some() {
                Some(Attention::TeardownUnfinished)
            } else {
                self.stranded.as_ref().map(|_| Attention::LoggedOut)
            },
            why_ended: None,
            replaced_sign_ins: None,
            cleaning: None,
            deletion: None,
        });
        // Known before the account has read its session and says so: a page
        // that ran on the backend before this one goes on with the same
        // sign-in, and does not make its client anew.
        if summary.phase == AccountPhase::Restoring
            && summary.sign_in.is_none()
            && self.user_id.is_some()
            && self.takeover.is_none()
        {
            summary.sign_in = self.attempt.clone();
        }
        // The sign-in a cleanup names is the one being cleaned up, whatever
        // the account reports.
        if let Some(cleanup) = &self.cleanup
            && cleanup.sign_in.is_some()
        {
            summary.sign_in = cleanup.sign_in.clone();
        }
        summary.cleaning = self.cleanup.as_ref().map(|c| Cleaning {
            removing: c.ends == Ends::Removed,
            running,
            deleted: c.op == CleanupOp::Deleted,
        });
        if self.cleanup.is_some() && !running {
            summary.phase = AccountPhase::Failed;
            summary.attention = Some(Attention::TeardownUnfinished);
        }
        summary.account = self
            .user_id
            .clone()
            .unwrap_or_else(|| pending_key(&self.slot));
        summary.label = self.label.clone();
        summary.order = order as u32;
        summary
    }
}

/// What a registry change may go by besides the registry.
struct Seen<'a> {
    summaries: &'a HashMap<String, AccountSummary>,
    removing: &'a HashSet<String>,
    running: &'a HashSet<String>,
}

/// What `AppBackend::load` found to do.
pub struct Loaded {
    pub app: Arc<AppBackend>,
    /// The accounts to start.
    pub slots: Vec<String>,
    /// Logins that were never finished, whose leftovers the caller deletes.
    pub abandoned: Vec<String>,
    /// Removals that stopped part way, which the caller finishes. A slot
    /// whose sign-in is being cleaned up without being removed is among
    /// `slots`: its account finishes the cleanup before anything else.
    pub removing: Vec<String>,
}

struct State {
    registry: Registry,
    /// What each account last reported, by slot.
    summaries: HashMap<String, AccountSummary>,
    /// Slots whose removal has started, from the moment it starts: before
    /// the registry has recorded it, which waits its turn.
    removing: HashSet<String>,
    /// Slots whose recorded cleanup is under way now, in this process or in
    /// an account that said so; the others stopped part way.
    running: HashSet<String>,
    /// Logins never finished whose prune could not be recorded: not used,
    /// shown as a cleanup that stopped, until a removal is recorded.
    blocked: HashSet<String>,
    /// Slots whose deletion request is being sent now, in this run.
    deleting: HashSet<String>,
    /// Slots whose homeserver answered that it deleted the account, with the
    /// sign-in that asked, when the removal could not be recorded: until it
    /// is (`DeletionChange::Confirmed`).
    confirmed: HashMap<String, String>,
}

pub struct AppBackend {
    host: Arc<dyn Host>,
    state: Mutex<State>,
    /// Bumped on every change, to wake the `accounts` streams.
    changed: watch::Sender<u64>,
    /// Keeps registry writes in the order they were made.
    saving: tokio::sync::Mutex<()>,
    /// Where an account whose homeserver deleted it, and which did its part
    /// of its removal, asks for the rest (`wanted_removals`).
    removals: Mutex<Option<tokio::sync::mpsc::UnboundedSender<String>>>,
}

/// The key commands and streams name a pending account by.
pub fn pending_key(slot: &str) -> String {
    format!("pending:{slot}")
}

impl AppBackend {
    /// Loads the registry, and says what there is to start, delete and
    /// finish.
    pub async fn load(host: Arc<dyn Host>) -> Result<Loaded> {
        // Notes an earlier build wrote with free text go first, whatever
        // the registry holds: also when no account is left to start.
        crate::account::purge_unsafe_notes(host.as_ref()).await;
        let mut registry: Registry = match host
            .load(REGISTRY_KEY)
            .await
            .context("reading the account registry")?
        {
            Some(json) => serde_json::from_str(&json).context("reading the account registry")?,
            None => Registry::default(),
        };
        let mut changed = false;
        // An MXID names one account. A registry from before that was the
        // rule may have the same user twice: the first in the switcher
        // keeps the MXID, the others are stranded, stores and all, for the
        // user to remove.
        let mut seen = std::collections::HashSet::new();
        for entry in &mut registry.accounts {
            let Some(user_id) = entry.user_id.clone() else {
                continue;
            };
            if !seen.insert(user_id.clone()) {
                host.save(&crate::account::stranded_key(&entry.slot), &user_id)
                    .await
                    .context("setting a second copy of an account aside")?;
                entry.user_id = None;
                entry.attempt = None;
                entry.stranded = Some(user_id);
                changed = true;
            }
        }
        // Every slot listed is one Dirac made.
        for entry in &registry.accounts {
            if !registry.known_slots.contains(&entry.slot) {
                registry.known_slots.push(entry.slot.clone());
                changed = true;
            }
        }
        // A removal is finished whatever the slot holds; a login that was
        // never finished is left for the caller to prune (`begin_prune`)
        // once nothing can still be using it; every other account starts,
        // and finishes a cleanup of its sign-in first.
        let mut removing = Vec::new();
        let mut abandoned = Vec::new();
        let mut slots = Vec::new();
        for entry in &mut registry.accounts {
            if entry.removing && entry.cleanup.is_none() {
                entry.cleanup = Some(Cleanup::removal());
                changed = true;
            }
            if entry.removed() {
                removing.push(entry.slot.clone());
            } else if entry.cleanup.is_none() && entry.user_id.is_none() && entry.stranded.is_none()
            {
                abandoned.push(entry.slot.clone());
            } else {
                slots.push(entry.slot.clone());
            }
        }

        let app = Arc::new(Self {
            host,
            state: Mutex::new(State {
                summaries: HashMap::new(),
                running: HashSet::new(),
                blocked: HashSet::new(),
                deleting: HashSet::new(),
                confirmed: HashMap::new(),
                removing: registry
                    .accounts
                    .iter()
                    .filter(|e| e.removed())
                    .map(|e| e.slot.clone())
                    .collect(),
                registry,
            }),
            changed: watch::channel(0).0,
            saving: tokio::sync::Mutex::new(()),
            removals: Mutex::new(None),
        });
        if changed {
            app.commit(|_| Ok(())).await?;
        }
        let committed: Vec<Takeover> = app
            .state
            .lock()
            .unwrap()
            .registry
            .accounts
            .iter()
            .filter_map(|entry| entry.takeover.clone())
            .collect();
        for takeover in committed {
            // The source is never treated as an abandoned login again,
            // including when a write must be retried on the next start.
            abandoned.retain(|slot| slot != &takeover.source);
            if let Err(error) = app.install_takeover(&takeover.slot).await {
                tracing::warn!(%error, "could not finish the committed recovery");
            }
        }
        Ok(Loaded {
            app,
            slots,
            abandoned,
            removing,
        })
    }

    /// Records the cleanup of a login that was never finished, found by
    /// `load`, once the caller made sure nothing uses its slot any more (on
    /// the web: it holds the lock of the slot's worker). None, and nothing is
    /// recorded, when the slot is in use again or being cleaned up already.
    /// The caller then deletes what the slot holds and finishes it
    /// (`finish_cleanup`), which forgets the slot.
    pub async fn begin_prune(&self, slot: &str) -> Result<Option<Cleanup>> {
        let cleanup = Cleanup {
            op: CleanupOp::Prune,
            sign_in: None,
            stores: None,
            ends: Ends::Removed,
        };
        let recorded = self
            .commit_seeing(|registry, seen| {
                if registry.accounts.iter().any(|entry| {
                    entry
                        .takeover
                        .as_ref()
                        .is_some_and(|takeover| takeover.source == slot)
                }) {
                    return Ok(None);
                }
                let Some(entry) = registry.accounts.iter_mut().find(|e| e.slot == slot) else {
                    return Ok(None);
                };
                if entry.user_id.is_some()
                    || entry.stranded.is_some()
                    || entry.cleanup.is_some()
                    || seen.removing.contains(slot)
                {
                    return Ok(None);
                }
                entry.cleanup = Some(cleanup.clone());
                Ok(Some(cleanup.clone()))
            })
            .await?;
        if recorded.is_some() {
            self.state.lock().unwrap().removing.insert(slot.to_owned());
            self.notify();
        }
        Ok(recorded)
    }

    /// Makes a change to the registry and stores it. A change that cannot
    /// be stored is not made, so that what this backend goes by is what the
    /// next run will read. Changes are made and stored one at a time.
    async fn commit<T>(&self, change: impl FnOnce(&mut Registry) -> Result<T>) -> Result<T> {
        self.commit_seeing(|registry, _| change(registry)).await
    }

    /// `commit`, for a change that goes by what the accounts last reported
    /// and which removals have started as well, as they are when its turn
    /// comes.
    async fn commit_seeing<T>(
        &self,
        change: impl FnOnce(&mut Registry, &Seen) -> Result<T>,
    ) -> Result<T> {
        let _order = self.saving.lock().await;
        // Made on a copy, and taken in only once stored: nothing reads a
        // change the next run may not see (a summary, the account list).
        let (next, value, json) = {
            let guard = self.state.lock().unwrap();
            let State {
                registry,
                summaries,
                removing,
                running,
                ..
            } = &*guard;
            let mut next = registry.clone();
            let seen = Seen {
                summaries,
                removing,
                running,
            };
            let value = change(&mut next, &seen)?;
            let json = serde_json::to_string(&next);
            (next, value, json)
        };
        let saved = match json {
            Ok(json) => self
                .host
                .save(REGISTRY_KEY, &json)
                .await
                .context("storing the account registry"),
            Err(error) => Err(BackendError::internal(format!(
                "storing the account registry: {error}"
            ))),
        };
        if let Err(error) = saved {
            // A failure after the new registry was written (a rename or a
            // directory sync that failed after the file was in place) may
            // have stored it all the same: what the next run will read
            // decides, so a change it holds is not taken back.
            let stored = self
                .host
                .load(REGISTRY_KEY)
                .await
                .ok()
                .flatten()
                .and_then(|json| serde_json::from_str::<Registry>(&json).ok());
            if stored.as_ref() != Some(&next) {
                return Err(error);
            }
        }
        self.state.lock().unwrap().registry = next;
        Ok(value)
    }

    fn notify(&self) {
        self.changed.send_modify(|n| *n = n.wrapping_add(1));
    }

    pub fn hello(&self, params: HelloParams) -> Result<Hello> {
        if params.protocol_version != PROTOCOL_VERSION {
            return Err(BackendError::unsupported(format!(
                "this backend speaks protocol version {PROTOCOL_VERSION}, the app version {}",
                params.protocol_version
            )));
        }
        Ok(Hello {
            protocol_version: PROTOCOL_VERSION,
            host: self.host.kind(),
            capabilities: self.host.capabilities(),
        })
    }

    pub fn app_state(&self) -> AppState {
        let state = self.state.lock().unwrap();
        let mut listed_users = Vec::new();
        let mut listed_sign_ins = Vec::new();
        let list = |into: &mut Vec<String>, one: Option<&String>| {
            if let Some(one) = one
                && !into.contains(one)
            {
                into.push(one.clone());
            }
        };
        for entry in &state.registry.accounts {
            list(&mut listed_users, entry.user_id.as_ref());
            list(&mut listed_users, entry.stranded.as_ref());
            list(&mut listed_sign_ins, entry.attempt.as_ref());
            list(
                &mut listed_sign_ins,
                entry.cleanup.as_ref().and_then(|c| c.sign_in.as_ref()),
            );
            list(
                &mut listed_sign_ins,
                entry.takeover.as_ref().map(|t| &t.sign_in),
            );
        }
        for summary in state.summaries.values() {
            list(&mut listed_users, summary.user_id.as_ref());
            list(&mut listed_sign_ins, summary.sign_in.as_ref());
        }
        AppState {
            last_active: state.registry.last_active.clone(),
            sessions_left: state.registry.sessions_left.clone(),
            retired: state.registry.retired.clone(),
            listed_users,
            listed_sign_ins,
        }
    }

    /// The user an account slot is, when it has logged in.
    pub fn user_of(&self, slot: &str) -> Option<String> {
        let state = self.state.lock().unwrap();
        state
            .registry
            .accounts
            .iter()
            .find(|entry| entry.slot == slot)
            .and_then(|entry| entry.user_id.clone())
    }

    /// Keeps `left` for the UI to tell the user, from a removal nobody
    /// waited on (one finished at the start).
    pub async fn note_session_left(&self, left: SessionLeft) -> Result<()> {
        self.commit(|registry| {
            // Once: a deleted account whose removal stops again is noted
            // again at the next start.
            if !registry.sessions_left.contains(&left) {
                registry.sessions_left.push(left);
            }
            Ok(())
        })
        .await
    }

    /// Forgets the sessions left in `told`, which the UI told the user:
    /// each once, and none it did not receive.
    pub async fn dismiss_sessions_left(&self, told: &[SessionLeft]) -> Result<()> {
        self.commit(|registry| {
            for left in told {
                if let Some(at) = registry.sessions_left.iter().position(|kept| kept == left) {
                    registry.sessions_left.remove(at);
                }
            }
            Ok(())
        })
        .await
    }

    /// Forgets the retired sign-ins in `done`, whose page data the page
    /// deleted.
    pub async fn dismiss_retired(&self, done: &[RetiredSignIn]) -> Result<()> {
        self.commit(|registry| {
            registry.retired.retain(|kept| !done.contains(kept));
            Ok(())
        })
        .await
    }

    /// Records a change to the deletion of a slot's sign-in. `Asked` is
    /// refused (`conflict`), and nothing recorded, unless the slot runs that
    /// sign-in and nothing is being cleaned up; the other changes are of
    /// that sign-in's record only, and change nothing of a later one.
    pub async fn deletion(&self, slot: &str, change: DeletionChange) -> Result<()> {
        match change {
            DeletionChange::Asked { sign_in, how } => {
                self.commit(|registry| {
                    let entry = registry
                        .accounts
                        .iter_mut()
                        .find(|e| e.slot == slot)
                        .ok_or_else(|| BackendError::not_found("no such account"))?;
                    if !entry.runs(&sign_in) || entry.cleanup.is_some() {
                        return Err(BackendError::new(
                            ErrorCode::Conflict,
                            "this sign-in no longer runs the account",
                        ));
                    }
                    // The newest way is the one the user waits on; the
                    // earlier attempts' record is kept beside it, for an
                    // attempt that comes to nothing.
                    let earlier = entry
                        .deletion
                        .take()
                        .filter(|earlier| earlier.sign_in == sign_in)
                        .map(|mut earlier| {
                            // One level is enough: the record in force when
                            // this attempt began.
                            earlier.earlier = None;
                            Box::new(earlier)
                        });
                    entry.deletion = Some(Deletion {
                        sign_in,
                        how,
                        // The page is open from now on; a request is not
                        // over yet.
                        ended_at: (how == DeletionHow::Page).then(now_ms),
                        earlier,
                    });
                    Ok(())
                })
                .await?;
                if how == DeletionHow::App {
                    self.state.lock().unwrap().deleting.insert(slot.to_owned());
                }
            }
            DeletionChange::NotKnown { sign_in, at } => {
                self.state.lock().unwrap().deleting.remove(slot);
                // This attempt is the one not known now: what was before it
                // says no more than it does.
                self.change_record(slot, &sign_in, |deletion| {
                    deletion.ended_at = Some(at);
                    deletion.earlier = None;
                })
                .await?;
            }
            DeletionChange::Waits { sign_in, at } => {
                if self.state.lock().unwrap().deleting.contains(slot) {
                    return Ok(());
                }
                self.change_record(slot, &sign_in, |deletion| {
                    deletion.ended_at.get_or_insert(at);
                })
                .await?;
            }
            DeletionChange::CameToNothing { sign_in } => {
                self.state.lock().unwrap().deleting.remove(slot);
                self.commit(|registry| {
                    if let Some(entry) = registry.accounts.iter_mut().find(|e| e.slot == slot)
                        && entry
                            .deletion
                            .as_ref()
                            .is_some_and(|deletion| deletion.sign_in == sign_in)
                    {
                        entry.deletion = entry
                            .deletion
                            .take()
                            .and_then(|deletion| deletion.earlier)
                            .map(|earlier| *earlier);
                    }
                    Ok(())
                })
                .await?;
            }
            DeletionChange::Refused { sign_in, at } => {
                self.state.lock().unwrap().deleting.remove(slot);
                self.change_record(slot, &sign_in, |deletion| {
                    deletion.ended_at = Some(at);
                    deletion.earlier = None;
                })
                .await?;
            }
            DeletionChange::Settled { sign_in, ended_at } => {
                self.commit(|registry| {
                    if let Some(entry) = registry.accounts.iter_mut().find(|e| e.slot == slot)
                        && entry.deletion.as_ref().is_some_and(|deletion| {
                            deletion.sign_in == sign_in && deletion.ended_at == Some(ended_at)
                        })
                    {
                        entry.deletion = None;
                    }
                    Ok(())
                })
                .await?;
            }
            DeletionChange::Confirmed { sign_in } => {
                let mut state = self.state.lock().unwrap();
                state.deleting.remove(slot);
                state.confirmed.insert(slot.to_owned(), sign_in);
            }
        }
        self.notify();
        Ok(())
    }

    /// Changes the record of `sign_in`'s deletion, if the slot holds one.
    async fn change_record(
        &self,
        slot: &str,
        sign_in: &str,
        change: impl FnOnce(&mut Deletion),
    ) -> Result<()> {
        self.commit(|registry| {
            if let Some(deletion) = registry
                .accounts
                .iter_mut()
                .find(|e| e.slot == slot)
                .and_then(|e| e.deletion.as_mut())
                .filter(|deletion| deletion.sign_in == sign_in)
            {
                change(deletion);
            }
            Ok(())
        })
        .await
    }

    /// The sign-in whose deletion its homeserver confirmed in this run while
    /// its removal could not be recorded.
    pub fn confirmed_deletion(&self, slot: &str) -> Option<String> {
        self.state.lock().unwrap().confirmed.get(slot).cloned()
    }

    /// The slot behind an account key: an MXID, or a pending key, which
    /// names the slot itself whatever it holds (what a removal of one exact
    /// slot names). An MXID names one slot at most (see `claim`).
    pub fn slot_of(&self, account: &str) -> Option<String> {
        let state = self.state.lock().unwrap();
        let entries = &state.registry.accounts;
        match account.strip_prefix("pending:") {
            Some(slot) => entries.iter().find(|e| e.slot == slot),
            None => entries
                .iter()
                .find(|e| e.user_id.as_deref() == Some(account)),
        }
        .map(|e| e.slot.clone())
    }

    /// Records that a slot is signed in as `user_id`, for the login
    /// `attempt`, before it starts on the new session. When another account
    /// on this device is that user already (an MXID is the key of one
    /// account only), nothing is recorded: the login switches to that
    /// account if it is signed in, and is refused while it is being removed
    /// or its session has ended.
    pub async fn claim(&self, slot: &str, user_id: &str, attempt: &str) -> Result<Claim> {
        // Decided under the registry's lock: a removal, which is marked
        // under it too, is either seen here or starts after the switch.
        let claim = self
            .commit_seeing(|registry, seen| {
                let entries = &mut registry.accounts;
                if let Some((order, existing)) = entries
                    .iter()
                    .enumerate()
                    .find(|(_, e)| e.slot != slot && e.user_id.as_deref() == Some(user_id))
                {
                    let recovery = entries
                        .iter()
                        .position(|entry| {
                            entry.slot == slot
                                && entry.user_id.is_none()
                                && entry.cleanup.is_none()
                                && !seen.removing.contains(&entry.slot)
                        })
                        .and_then(|at| {
                            let target = entries[at].resume.as_ref()?;
                            existing.can_resume(target, seen).then(|| (at, target.clone()))
                        });
                    if let Some((at, target)) = recovery {
                        // This remains a pending entry. Record exactly
                        // which staged session proved the target's MXID.
                        entries[at].attempt = Some(attempt.to_owned());
                        return Ok(Claim::RecoveryStaged(target));
                    }
                    let listed = existing.listed(
                        order,
                        seen.summaries.get(&existing.slot),
                        seen.running.contains(&existing.slot),
                    );
                    let removing = existing.removed() || seen.removing.contains(&existing.slot);
                    if existing.cleanup.is_some() && !removing {
                        return Err(BackendError::new(
                            ErrorCode::Conflict,
                            format!(
                                "{user_id} is being signed out on this device. Try again once that is done."
                            ),
                        ));
                    }
                    let switched = switch_to(user_id, removing, &listed)?;
                    // Signed in to again: the attempt that signed it in
                    // first cannot take it back, shown already or not.
                    entries[order].attempt_token = None;
                    return Ok(switched);
                }
                let Some(entry) = entries.iter_mut().find(|e| e.slot == slot) else {
                    return Err(BackendError::not_found("no such account"));
                };
                if entry.cleanup.is_some() {
                    return Err(BackendError::new(
                        ErrorCode::Conflict,
                        "Dirac is still removing data from a previous sign-in",
                    ));
                }
                entry.user_id = Some(user_id.to_owned());
                entry.attempt = Some(attempt.to_owned());
                entry.keep_deletion_of(Some(attempt));
                Ok(Claim::Made)
            })
            .await?;
        if claim == Claim::Made {
            self.notify();
        }
        Ok(claim)
    }

    /// Records the cleanup of a slot's sign-in, before anything of it is
    /// changed: from here on no login claims the slot and no login of its
    /// user switches to it, and a cleanup that stops part way is finished
    /// at the next start. A cleanup recorded already stays the one in force
    /// (it names what is left of its sign-in); a removal asked for over it
    /// makes it end with the slot removed. Returns the cleanup in force.
    /// Fails, and nothing is recorded, when the registry cannot be stored:
    /// the caller changes nothing then.
    pub async fn begin_cleanup(&self, slot: &str, cleanup: Cleanup) -> Result<Cleanup> {
        self.begin_cleanup_for(slot, cleanup, None).await
    }

    /// Records the removal of a slot that `asked` asks for, as
    /// `begin_cleanup` does, once the registry finds it may go
    /// (`check_removal`), in the same commit: nothing is recorded or changed
    /// when it may not.
    pub async fn begin_removal(&self, slot: &str, asked: &RemoveParams) -> Result<Cleanup> {
        self.begin_cleanup_for(slot, Cleanup::removal(), Some(asked))
            .await
    }

    async fn begin_cleanup_for(
        &self,
        slot: &str,
        cleanup: Cleanup,
        asked: Option<&RemoveParams>,
    ) -> Result<Cleanup> {
        let removal = cleanup.ends == Ends::Removed;
        let cleanup_op = cleanup.op;
        if let Some(asked) = asked {
            // Refused before anything changes, the `removing` mark included.
            let state = self.state.lock().unwrap();
            if let Some(entry) = state.registry.accounts.iter().find(|e| e.slot == slot) {
                check_removal(entry, state.summaries.get(slot), asked)?;
            }
        }
        if removal {
            // At once, for a claim already waiting for the registry.
            self.state.lock().unwrap().removing.insert(slot.to_owned());
        }
        let recorded = self
            .commit_seeing(|registry, seen| {
                if registry.accounts.iter().any(|entry| {
                    entry
                        .takeover
                        .as_ref()
                        .is_some_and(|takeover| entry.slot == slot || takeover.source == slot)
                }) {
                    return Err(BackendError::new(
                        ErrorCode::Conflict,
                        "the replacement session is being installed",
                    ));
                }
                let Some(entry) = registry.accounts.iter_mut().find(|e| e.slot == slot) else {
                    return Err(BackendError::not_found("no such account"));
                };
                if let Some(asked) = asked {
                    check_removal(entry, seen.summaries.get(slot), asked)?;
                }
                // The removal of an account its homeserver deleted is of the
                // sign-in that asked, and only while the slot still runs it
                // and holds its record: a later sign-in of the slot (a
                // replacement completed meanwhile) stays as it is.
                if cleanup.op == CleanupOp::Deleted {
                    let asking = cleanup.sign_in.as_deref().unwrap_or_default();
                    let recorded_for = entry
                        .deletion
                        .as_ref()
                        .is_some_and(|deletion| deletion.sign_in == asking);
                    if !recorded_for || !entry.runs(asking) {
                        return Err(BackendError::new(
                            ErrorCode::Conflict,
                            "the account was used to sign in again after the deletion request",
                        ));
                    }
                    entry.deletion = None;
                    // Told once, in the same change: whatever stops the
                    // removal or the UI from here on, the user learns that
                    // the homeserver deleted it (`app.dismissSessionsLeft`).
                    let left = SessionLeft {
                        user_id: entry.user_id.clone(),
                        never_reached: false,
                        deleted: true,
                    };
                    if !registry.sessions_left.contains(&left) {
                        registry.sessions_left.push(left);
                    }
                }
                let recorded = match entry.cleanup.take() {
                    Some(mut existing) => {
                        if removal {
                            existing.ends = Ends::Removed;
                        }
                        // A cleanup of the same sign-in becomes the one of
                        // its deletion: nothing is asked of the homeserver.
                        if cleanup.op == CleanupOp::Deleted
                            && existing
                                .sign_in
                                .as_deref()
                                .is_none_or(|s| Some(s) == cleanup.sign_in.as_deref())
                        {
                            existing.op = CleanupOp::Deleted;
                        }
                        // A cleanup of the whole slot learns which sign-in
                        // it is cleaning up before that sign-in's session
                        // goes (`account::located`).
                        if existing.sign_in.is_none() && cleanup.sign_in.is_some() {
                            existing.sign_in = cleanup.sign_in;
                            existing.stores = cleanup.stores;
                        }
                        existing
                    }
                    None => cleanup,
                };
                entry.cleanup = Some(recorded.clone());
                Ok(recorded)
            })
            .await;
        match &recorded {
            Ok(_) => {
                let mut state = self.state.lock().unwrap();
                state.running.insert(slot.to_owned());
                state.blocked.remove(slot);
                if cleanup_op == CleanupOp::Deleted {
                    state.confirmed.remove(slot);
                    state.deleting.remove(slot);
                }
                drop(state);
                self.notify();
            }
            Err(_) if removal => {
                let mut state = self.state.lock().unwrap();
                let recorded = state
                    .registry
                    .accounts
                    .iter()
                    .any(|e| e.slot == slot && e.removed());
                if !recorded {
                    state.removing.remove(slot);
                }
            }
            Err(_) => {}
        }
        recorded
    }

    /// Keeps a login never finished, whose prune could not be recorded, from
    /// being used: it shows as a cleanup that stopped part way, which a
    /// removal finishes.
    pub fn block(&self, slot: &str) {
        self.state.lock().unwrap().blocked.insert(slot.to_owned());
        self.notify();
    }

    /// Says whether the cleanup recorded for `slot` is under way: it is from
    /// the moment it is recorded, and a caller that goes on with one
    /// recorded earlier says so, and says when it stopped part way.
    pub fn cleanup_running(&self, slot: &str, running: bool) {
        {
            let mut state = self.state.lock().unwrap();
            if running {
                state.running.insert(slot.to_owned());
            } else {
                state.running.remove(slot);
            }
        }
        self.notify();
    }

    /// The slots whose account was deleted on its homeserver and did its
    /// part of its removal: the caller finishes each removal, as one found at
    /// the start. Only the last receiver taken hears of them.
    pub fn wanted_removals(&self) -> tokio::sync::mpsc::UnboundedReceiver<String> {
        let (sender, receiver) = tokio::sync::mpsc::unbounded_channel();
        *self.removals.lock().unwrap() = Some(sender);
        receiver
    }

    /// Asks for the rest of the removal of a slot whose deletion was
    /// recorded, once its account stopped (`Claims::cleanup_stopped`).
    fn deleted_stopped(&self, slot: &str) {
        if self
            .cleanup_of(slot)
            .is_some_and(|cleanup| cleanup.op == CleanupOp::Deleted)
            && let Some(removals) = self.removals.lock().unwrap().as_ref()
        {
            let _ = removals.send(slot.to_owned());
        }
    }

    /// The cleanup recorded for a slot, if any.
    pub fn cleanup_of(&self, slot: &str) -> Option<Cleanup> {
        let state = self.state.lock().unwrap();
        state
            .registry
            .accounts
            .iter()
            .find(|e| e.slot == slot)
            .and_then(|e| e.cleanup.clone())
    }

    /// Replaces a slot's cleanup by how the slot ends, in one commit, once
    /// everything the device stored for its sign-in is gone: a blank login
    /// again, or no slot. Only the cleanup of `cleanup`'s sign-in is
    /// finished, never one recorded since. A session the homeserver was not
    /// told had ended is kept on the list of those to end later.
    pub async fn finish_cleanup(&self, slot: &str, cleanup: &Cleanup) -> Result<()> {
        let unended = crate::account::has_unended(self.host.as_ref(), slot).await;
        // A slot that stores another sign-in's session than the cleanup's
        // (left alone by it): that sign-in, its entry and its stores stay,
        // and the cleanup is dropped instead of finished.
        let foreign = crate::account::held_by_other(self.host.as_ref(), slot, cleanup).await;
        let finished = self
            .commit(|registry| {
                let Some(at) = registry.accounts.iter().position(|e| e.slot == slot) else {
                    return Ok(None);
                };
                let entry = &mut registry.accounts[at];
                let Some(recorded) = entry.cleanup.clone() else {
                    return Ok(None);
                };
                if recorded.sign_in != cleanup.sign_in {
                    return Ok(None);
                }
                if foreign {
                    tracing::warn!(%slot, "a cleanup of a sign-in the slot no longer stores is dropped");
                    entry.cleanup = None;
                    entry.removing = false;
                    return Ok(Some(None));
                }
                let user_id = entry.user_id.clone();
                match recorded.ends {
                    Ends::Freed => {
                        entry.cleanup = None;
                        entry.user_id = None;
                        entry.attempt = None;
                        entry.deletion = None;
                    }
                    Ends::Removed => {
                        registry.accounts.remove(at);
                    }
                }
                if user_id.is_some() && registry.last_active == user_id {
                    registry.last_active = None;
                }
                // What the page kept of the sign-in goes too, wherever it
                // hears of this.
                if let Some(account) = user_id.clone() {
                    let retired = RetiredSignIn {
                        account,
                        sign_in: recorded.sign_in.clone(),
                    };
                    if !registry.retired.contains(&retired) {
                        registry.retired.push(retired);
                    }
                }
                // A slot that stays keeps its own sessions to end, which its
                // account alone tries again; the hub tries those of a slot
                // that went, which no account runs: one writer each.
                if unended
                    && recorded.ends == Ends::Removed
                    && !registry.unended.iter().any(|s| s == slot)
                {
                    registry.unended.push(slot.to_owned());
                }
                Ok(Some(Some(recorded.ends)))
            })
            .await?;
        if let Some(ends) = finished {
            {
                let mut state = self.state.lock().unwrap();
                state.removing.remove(slot);
                state.running.remove(slot);
                state.confirmed.remove(slot);
                state.deleting.remove(slot);
                if ends == Some(Ends::Removed) {
                    state.summaries.remove(slot);
                }
            }
            self.notify();
        }
        Ok(())
    }

    /// Gives a slot's user up: its login did not go through after all, or
    /// it logged out. The slot is a blank login again. With an `attempt`,
    /// only that login's claim is given up: a claim that has been replaced
    /// since, or was never recorded, stays as it is. Without one, whatever
    /// the slot holds goes, which only the slot's own account does, between
    /// logins.
    pub async fn release(&self, slot: &str, attempt: Option<&str>) -> Result<()> {
        let released = self
            .commit(|registry| {
                let Some(entry) = registry.accounts.iter_mut().find(|e| e.slot == slot) else {
                    return Ok(false);
                };
                if attempt.is_some() && entry.attempt.as_deref() != attempt {
                    return Ok(false);
                }
                entry.attempt = None;
                entry.deletion = None;
                let Some(user_id) = entry.user_id.take() else {
                    return Ok(false);
                };
                if registry.last_active.as_deref() == Some(&user_id) {
                    registry.last_active = None;
                }
                Ok(true)
            })
            .await?;
        if released {
            self.notify();
        }
        Ok(())
    }

    /// Registers a new, empty account and returns its slot, recording the
    /// token of the attempt it is for, if any.
    pub async fn begin_login(&self, attempt: Option<String>) -> Result<String> {
        self.begin_login_for(attempt, None).await
    }

    pub async fn begin_login_for(
        &self,
        attempt: Option<String>,
        resume: Option<dirac_protocol::accounts::ResumeLogin>,
    ) -> Result<String> {
        let slot = random_id();
        self.commit_seeing(|registry, seen| {
            if let Some(target) = &resume
                && !registry
                    .accounts
                    .iter()
                    .any(|entry| entry.can_resume(target, seen))
            {
                return Err(BackendError::new(
                    ErrorCode::Conflict,
                    "the account is no longer waiting for a replacement session",
                ));
            }
            let mut entry = Entry::new(slot.clone());
            entry.attempt_token = attempt.filter(|token| !token.is_empty());
            entry.resume = resume;
            registry.accounts.push(entry);
            registry.known_slots.push(slot.clone());
            Ok(())
        })
        .await?;
        self.notify();
        Ok(slot)
    }

    /// Commits the authorization for an already staged session to take
    /// over its target. Removal and other confirmations use the same
    /// registry lock. The destination keeps its entry and ordering.
    pub async fn commit_takeover(
        &self,
        source: &str,
        token: &str,
        sign_in: &str,
        authenticated_user: &str,
    ) -> Result<Takeover> {
        let takeover = self
            .commit_seeing(|registry, seen| {
                let conflict = || {
                    BackendError::new(
                        ErrorCode::Conflict,
                        "the replacement login can no longer be confirmed",
                    )
                };
                let pending = registry
                    .accounts
                    .iter()
                    .find(|entry| entry.slot == source)
                    .filter(|entry| {
                        entry.user_id.is_none()
                            && entry.attempt_token.as_deref() == Some(token)
                            && entry.attempt.as_deref() == Some(sign_in)
                            && entry.cleanup.is_none()
                            && !seen.removing.contains(source)
                    })
                    .ok_or_else(conflict)?;
                let target = pending.resume.clone().ok_or_else(conflict)?;
                let destination = registry
                    .accounts
                    .iter_mut()
                    .find(|entry| {
                        entry.slot == target.slot
                            && entry.user_id.as_deref() == Some(authenticated_user)
                    })
                    .ok_or_else(conflict)?;
                if let Some(takeover) = &destination.takeover {
                    return if takeover.source == source && takeover.sign_in == sign_in {
                        Ok(takeover.clone())
                    } else {
                        Err(conflict())
                    };
                }
                if !destination.can_resume(&target, seen) {
                    return Err(conflict());
                }
                let takeover = Takeover {
                    slot: target.slot.clone(),
                    source: source.to_owned(),
                    user_id: authenticated_user.to_owned(),
                    previous_sign_in: target.sign_in.clone(),
                    previous_generation: destination.attempt.clone(),
                    sign_in: sign_in.to_owned(),
                };
                destination.takeover = Some(takeover.clone());
                Ok(takeover)
            })
            .await?;
        self.notify();
        Ok(takeover)
    }

    pub async fn confirm_recovery(
        &self,
        params: dirac_protocol::accounts::ConfirmRecoveryParams,
    ) -> Result<Takeover> {
        let source = params
            .pending
            .strip_prefix("pending:")
            .ok_or_else(|| BackendError::bad_request("expected a pending account"))?;
        let committed = {
            let state = self.state.lock().unwrap();
            let from_attempt = state.registry.accounts.iter().any(|entry| {
                entry.slot == source && entry.attempt_token.as_deref() == Some(&params.attempt)
            });
            state
                .registry
                .accounts
                .iter()
                .filter_map(|entry| entry.takeover.as_ref())
                .find(|takeover| from_attempt && takeover.source == source)
                .cloned()
        };
        if let Some(takeover) = committed {
            return Ok(takeover);
        }
        let (sign_in, user_id) =
            crate::account::staged_recovery_proof(self.host.as_ref(), source).await?;
        self.commit_takeover(source, &params.attempt, &sign_in, &user_id)
            .await
    }

    pub async fn install_takeover(&self, slot: &str) -> Result<()> {
        let takeover = self
            .state
            .lock()
            .unwrap()
            .registry
            .accounts
            .iter()
            .find(|entry| entry.slot == slot)
            .and_then(|entry| entry.takeover.clone())
            .ok_or_else(|| BackendError::not_found("no committed replacement for this account"))?;
        crate::account::install_takeover(self.host.as_ref(), slot, &takeover).await?;
        self.finish_takeover(slot, &takeover).await
    }

    /// Completes the registry change after the destination has durably
    /// taken the source session. A cleanup of the source may then delete
    /// its own stores, since it no longer holds the token.
    pub async fn finish_takeover(&self, slot: &str, takeover: &Takeover) -> Result<()> {
        self.commit(|registry| {
            let destination = registry
                .accounts
                .iter_mut()
                .find(|entry| entry.slot == slot)
                .ok_or_else(|| BackendError::not_found("no such recovery destination"))?;
            if destination.takeover.is_none()
                && destination.attempt.as_deref() == Some(&takeover.sign_in)
            {
                return Ok(());
            }
            if destination.takeover.as_ref() != Some(takeover) {
                return Err(BackendError::new(
                    ErrorCode::Conflict,
                    "the replacement login changed",
                ));
            }
            destination.attempt = Some(takeover.sign_in.clone());
            destination.takeover = None;
            // Signed in to again, as in `claim`.
            destination.attempt_token = None;
            destination.keep_deletion_of(Some(&takeover.sign_in));
            registry
                .accounts
                .retain(|entry| entry.slot != takeover.source);
            Ok(())
        })
        .await?;
        self.notify();
        Ok(())
    }

    /// Slots this registry made that it no longer lists: what is still
    /// stored under their names is left over from them (a removal stopped
    /// after its entry went, or a login another backend made beside this
    /// one), for a sweep to delete.
    pub fn unlisted_known(&self) -> Vec<String> {
        let state = self.state.lock().unwrap();
        let registry = &state.registry;
        registry
            .known_slots
            .iter()
            .filter(|slot| {
                !registry.accounts.iter().any(|e| e.slot == **slot)
                    && !state.removing.contains(*slot)
            })
            .cloned()
            .collect()
    }

    /// Whether this registry made `slot`.
    pub fn knows(&self, slot: &str) -> bool {
        let state = self.state.lock().unwrap();
        state.registry.known_slots.iter().any(|s| s == slot)
    }

    /// Forgets a slot nothing is left of (see `unlisted_known`).
    pub async fn forget_known(&self, slot: &str) -> Result<()> {
        self.commit(|registry| {
            if !registry.accounts.iter().any(|e| e.slot == slot) {
                registry.known_slots.retain(|s| s != slot);
            }
            Ok(())
        })
        .await
    }

    /// The removed accounts whose session is still to be ended.
    pub fn unended(&self) -> Vec<String> {
        self.state.lock().unwrap().registry.unended.clone()
    }

    /// Tries again, in the background, to end the sessions of removed
    /// accounts that the homeserver was not told had ended.
    pub fn end_unended_later(self: &Arc<Self>) {
        // Only of slots that went: a slot still listed is its account's.
        let unended: Vec<String> = {
            let state = self.state.lock().unwrap();
            state
                .registry
                .unended
                .iter()
                .filter(|slot| !state.registry.accounts.iter().any(|e| e.slot == **slot))
                .cloned()
                .collect()
        };
        if unended.is_empty() {
            return;
        }
        let app = self.clone();
        matrix_sdk::executor::spawn(async move {
            for slot in unended {
                if !crate::account::end_unended(app.host.as_ref(), &slot).await {
                    continue;
                }
                let ended = app
                    .commit(|registry| {
                        registry.unended.retain(|s| *s != slot);
                        Ok(())
                    })
                    .await;
                if let Err(error) = ended {
                    tracing::warn!(%error, "could not record that a session ended");
                }
            }
        });
    }

    pub async fn reorder(&self, accounts: &[String]) -> Result<()> {
        self.commit(|registry| {
            let position = |entry: &Entry| {
                let key = entry
                    .user_id
                    .clone()
                    .unwrap_or_else(|| pending_key(&entry.slot));
                accounts
                    .iter()
                    .position(|a| *a == key)
                    .unwrap_or(usize::MAX)
            };
            // Stable, so accounts the UI did not name keep their order at
            // the end.
            registry.accounts.sort_by_key(position);
            Ok(())
        })
        .await?;
        self.notify();
        Ok(())
    }

    pub async fn set_label(&self, account: &str, label: Option<String>) -> Result<()> {
        let slot = self
            .slot_of(account)
            .ok_or_else(|| BackendError::not_found("no such account"))?;
        self.commit(|registry| {
            if let Some(entry) = registry.accounts.iter_mut().find(|e| e.slot == slot) {
                entry.label = label.filter(|l| !l.trim().is_empty());
            }
            Ok(())
        })
        .await?;
        self.notify();
        Ok(())
    }

    /// This device's push token, when it has one.
    pub fn push_token(&self) -> Option<SetPushTokenParams> {
        self.state.lock().unwrap().registry.push.clone()
    }

    /// Keeps this device's push token for the next start, or forgets it.
    pub async fn set_push_token(&self, token: Option<SetPushTokenParams>) -> Result<()> {
        self.commit(|registry| {
            registry.push = token;
            Ok(())
        })
        .await
    }

    /// Makes an account the one the app opens to. Decided under the
    /// registry's lock: an account removed, or being removed, meanwhile is
    /// refused. From then on it is an account the user has opened, in
    /// whichever window: the attempt that signed it in cannot take it back.
    pub async fn set_active(&self, account: &str) -> Result<()> {
        self.commit_seeing(|registry, seen| {
            let listed =
                registry
                    .accounts
                    .iter_mut()
                    .find(|e| match account.strip_prefix("pending:") {
                        Some(slot) => e.slot == slot,
                        None => e.user_id.as_deref() == Some(account),
                    });
            match listed {
                Some(entry) if !entry.removed() && !seen.removing.contains(&entry.slot) => {
                    if entry.user_id.is_some() {
                        entry.attempt_token = None;
                    }
                }
                _ => return Err(BackendError::not_found("no such account")),
            }
            registry.last_active = Some(account.to_owned());
            Ok(())
        })
        .await
    }

    /// Takes in what an account reports about itself. Returns false when
    /// the registry does not know the account. Which user a slot is comes
    /// from `claim` and `release` alone.
    pub async fn update_summary(&self, summary: AccountSummary) -> Result<bool> {
        {
            let mut state = self.state.lock().unwrap();
            if !state
                .registry
                .accounts
                .iter()
                .any(|e| e.slot == summary.slot)
            {
                return Ok(false);
            }
            if summary.cleaning.is_some_and(|c| !c.running) {
                state.running.remove(&summary.slot);
            }
            state.summaries.insert(summary.slot.clone(), summary);
        }
        self.notify();
        Ok(true)
    }

    /// Every account as the switcher shows it, in order.
    pub fn accounts(&self) -> Vec<AccountSummary> {
        let state = self.state.lock().unwrap();
        state
            .registry
            .accounts
            .iter()
            .enumerate()
            .map(|(order, entry)| {
                let mut summary = entry.listed(
                    order,
                    state.summaries.get(&entry.slot),
                    state.running.contains(&entry.slot),
                );
                summary.deletion = shown_deletion(entry, &state, &summary);
                if state.blocked.contains(&entry.slot) {
                    summary.phase = AccountPhase::Failed;
                    summary.attention = Some(Attention::TeardownUnfinished);
                    summary.cleaning = Some(Cleaning {
                        removing: true,
                        running: false,
                        deleted: false,
                    });
                }
                summary
            })
            .collect()
    }

    pub async fn accounts_stream(&self, emitter: &Emitter) -> Result<()> {
        let mut changed = self.changed.subscribe();
        let keyed = |accounts: &[AccountSummary]| {
            accounts
                .iter()
                .map(|a| (a.account.clone(), a.clone()))
                .collect::<Vec<_>>()
        };
        let mut differ = KeyedDiffer::new();
        let accounts = self.accounts();
        differ.reset(keyed(&accounts));
        emitter.snap(&accounts);
        while changed.changed().await.is_ok() {
            emitter.diff(&differ.update(keyed(&self.accounts())));
        }
        Ok(())
    }
}

/// What the summary says of a deletion of the slot's sign-in: only of the
/// sign-in it shows, when it shows one.
fn shown_deletion(entry: &Entry, state: &State, summary: &AccountSummary) -> Option<DeletionState> {
    let shown = |sign_in: &str| summary.sign_in.as_deref().is_none_or(|s| s == sign_in);
    if entry
        .cleanup
        .as_ref()
        .is_some_and(|cleanup| cleanup.op == CleanupOp::Deleted)
    {
        return Some(DeletionState::Confirmed);
    }
    if let Some(sign_in) = state.confirmed.get(&entry.slot)
        && shown(sign_in)
    {
        return Some(DeletionState::Confirmed);
    }
    let deletion = entry.deletion.as_ref().filter(|d| shown(&d.sign_in))?;
    Some(match deletion.how {
        DeletionHow::Page => DeletionState::OnProviderPage,
        DeletionHow::App if state.deleting.contains(&entry.slot) => DeletionState::UnderWay,
        DeletionHow::App => DeletionState::NotKnown,
    })
}

/// Whether `asked` may remove the slot of `entry`, which last reported
/// `summary`. A blank login (no user, no cleanup) and a stranded copy go for
/// any reason. A slot with a user, signed in or not, goes only for the
/// user's press on the sign-in it shows (`user`), for that press on the
/// screen of a session the homeserver ended, when this backend recorded
/// exactly that (`sessionEnded`), or for the attempt the login was begun
/// for (`abandonedLogin` with its token). A slot whose cleanup is recorded
/// already goes for the user or its attempt.
fn check_removal(
    entry: &Entry,
    summary: Option<&AccountSummary>,
    asked: &RemoveParams,
) -> Result<()> {
    let refused = |why: &str| {
        Err(BackendError::new(
            ErrorCode::Conflict,
            format!("not removed: {why}"),
        ))
    };
    let own_attempt = || {
        entry.attempt_token.is_some() && entry.attempt_token.as_deref() == asked.attempt.as_deref()
    };
    if entry.user_id.is_none() && entry.cleanup.is_none() && !entry.removing {
        return Ok(());
    }
    // Whether its homeserver deleted it is not known: the user is told so
    // before it goes, whichever page or way asks (the removal of a deleted
    // account is the backend's own, `CleanupOp::Deleted`).
    if entry.deletion.is_some() && asked.deletion_acknowledged != Some(true) {
        return Err(BackendError::new(
            ErrorCode::DeletionUnresolved,
            "not removed: whether its homeserver deleted the account is not known",
        ));
    }
    if entry.cleanup.is_some() || entry.removing {
        return match asked.reason {
            RemoveReason::User => Ok(()),
            RemoveReason::AbandonedLogin if own_attempt() => Ok(()),
            _ => refused("its sign-out is only finished by the user"),
        };
    }
    // As the list names it, which is what was asked by: before the account's
    // own report as well.
    let same_sign_in = asked.sign_in == entry.listed(0, summary, false).sign_in;
    match asked.reason {
        RemoveReason::User if same_sign_in => Ok(()),
        RemoveReason::User => refused("the sign-in it was asked for is not the account's"),
        RemoveReason::SessionEnded => {
            let ended = summary.is_some_and(|s| s.attention == Some(Attention::LoggedOut));
            if !ended {
                refused("the homeserver did not end this session")
            } else if !same_sign_in {
                refused("the sign-in it was asked for is not the account's")
            } else {
                Ok(())
            }
        }
        RemoveReason::AbandonedLogin if own_attempt() => Ok(()),
        RemoveReason::AbandonedLogin => refused("the attempt did not begin this login"),
    }
}

/// Whether a login of `user_id` may switch to the account in `slot`, which
/// is that user already: only while it is signed in and staying.
fn switch_to(user_id: &str, removing: bool, summary: &AccountSummary) -> Result<Claim> {
    let refused = |why: &str| {
        Err(BackendError::new(
            ErrorCode::Conflict,
            format!("{user_id} {why}"),
        ))
    };
    if removing {
        return refused("is being removed from this device. Try again once it is gone.");
    }
    let signed_in = matches!(summary.phase, AccountPhase::Ready | AccountPhase::Restoring)
        && !matches!(
            summary.attention,
            Some(Attention::LoggedOut | Attention::TeardownUnfinished)
        );
    if !signed_in {
        return refused(
            "is already on this device, but signed out. Remove it from this device, then sign in again.",
        );
    }
    Ok(Claim::Existing {
        device_id: summary.device_id.clone(),
    })
}

#[cfg_attr(target_family = "wasm", matrix_sdk::async_trait(?Send))]
#[cfg_attr(not(target_family = "wasm"), matrix_sdk::async_trait)]
impl crate::account::Claims for AppBackend {
    async fn claim(&self, slot: &str, user_id: &str, attempt: &str) -> Result<Claim> {
        AppBackend::claim(self, slot, user_id, attempt).await
    }

    async fn release(&self, slot: &str, attempt: Option<&str>) -> Result<()> {
        AppBackend::release(self, slot, attempt).await
    }

    async fn begin_cleanup(&self, slot: &str, cleanup: Cleanup) -> Result<Cleanup> {
        AppBackend::begin_cleanup(self, slot, cleanup).await
    }

    async fn finish_cleanup(&self, slot: &str, cleanup: &Cleanup) -> Result<()> {
        AppBackend::finish_cleanup(self, slot, cleanup).await
    }

    async fn cleanup_stopped(&self, slot: &str) {
        self.cleanup_running(slot, false);
        self.deleted_stopped(slot);
    }

    async fn deletion(&self, slot: &str, change: DeletionChange) -> Result<()> {
        AppBackend::deletion(self, slot, change).await
    }
}

#[cfg(test)]
mod tests {
    use dirac_protocol::accounts::AccountPhase;

    use super::*;
    use crate::host::flaky::FlakyHost;

    fn temp_dir() -> std::path::PathBuf {
        std::env::temp_dir().join(format!("dirac-registry-{}", random_id()))
    }

    /// Notes of why accounts stopped that an earlier build wrote with free
    /// text are gone after the first start, also with no account listed,
    /// and so is what a write of them cut short left beside them.
    #[tokio::test]
    async fn a_start_with_no_account_drops_notes_with_anyone_elses_words() {
        let dir = temp_dir();
        let host: Arc<dyn Host> = Arc::new(crate::host::native::DirHost::new(&dir, "test"));
        let words = r#"[{"at":1,"slot":"abc123","what":"the account could not start","detail":"syt_secret rejected for @someone:example.org"}]"#;
        host.save("diagnostics/why-ended", words).await.unwrap();
        // A write cut short between the file and its rename.
        let tmp = dir.join("values").join("diagnostics_why_ended.tmp");
        assert!(
            dir.join("values")
                .join("diagnostics_why_ended.json")
                .exists()
        );
        std::fs::write(&tmp, words).unwrap();
        assert!(
            host.load_unsaved("diagnostics/why-ended")
                .await
                .unwrap()
                .is_some()
        );

        let loaded = AppBackend::load(host.clone()).await.unwrap();
        assert!(loaded.slots.is_empty());
        assert_eq!(host.load("diagnostics/why-ended").await.unwrap(), None);
        assert_eq!(
            host.load_unsaved("diagnostics/why-ended").await.unwrap(),
            None
        );
        assert!(!tmp.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_claim_that_cannot_be_stored_is_undone() {
        let dir = temp_dir();
        let host = FlakyHost::new(&dir);
        let app = AppBackend::load(host.clone()).await.unwrap().app;
        let first = app.begin_login(None).await.unwrap();
        let second = app.begin_login(None).await.unwrap();

        host.fail_saving(Some(REGISTRY_KEY));
        let error = app
            .claim(&first, "@me:example.org", "a")
            .await
            .expect_err("the registry cannot be stored");
        assert_eq!(error.code, ErrorCode::Internal);
        // The user is free: the claim that failed holds nothing.
        assert_eq!(app.slot_of("@me:example.org"), None);
        host.fail_saving(None);
        app.claim(&second, "@me:example.org", "b").await.unwrap();
        assert_eq!(app.slot_of("@me:example.org"), Some(second.clone()));

        // A release that cannot be stored keeps the claim, as the next run
        // would read it.
        host.fail_saving(Some(REGISTRY_KEY));
        app.release(&second, None).await.expect_err("not stored");
        assert_eq!(app.slot_of("@me:example.org"), Some(second));
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn asking(account: &str, reason: RemoveReason) -> RemoveParams {
        RemoveParams {
            account: account.to_owned(),
            reason,
            sign_in: None,
            attempt: None,
            deletion_acknowledged: None,
        }
    }

    /// Reports `slot` as signed in as the sign-in `sign_in`, with `attention`.
    async fn report(app: &AppBackend, slot: &str, sign_in: &str, attention: Option<Attention>) {
        let mut summary = app.accounts().into_iter().find(|s| s.slot == slot).unwrap();
        summary.phase = AccountPhase::Ready;
        summary.sign_in = Some(sign_in.to_owned());
        summary.attention = attention;
        app.update_summary(summary).await.unwrap();
    }

    #[tokio::test]
    async fn recovery_attempt_is_separate_and_requires_the_ended_sign_in() {
        use dirac_protocol::accounts::ResumeLogin;

        let dir = temp_dir();
        let host = FlakyHost::new(&dir);
        let app = AppBackend::load(host.clone()).await.unwrap().app;
        let user = "@me:example.org";
        let slot = app.begin_login(None).await.unwrap();
        app.claim(&slot, user, "original").await.unwrap();
        let target = ResumeLogin {
            slot: slot.clone(),
            sign_in: Some("original".to_owned()),
        };

        report(&app, &slot, "original", None).await;
        assert!(
            app.begin_login_for(None, Some(target.clone()))
                .await
                .is_err()
        );
        report(&app, &slot, "original", Some(Attention::LoggedOut)).await;
        let original = app.accounts().into_iter().find(|s| s.slot == slot).unwrap();
        let old_location = host.store_location(&slot, crate::host::Stores::Legacy);
        std::fs::create_dir_all(&old_location).unwrap();
        let old_index = std::path::Path::new(&old_location).join("search.sqlite3");
        std::fs::write(&old_index, "index sentinel").unwrap();
        let pending = app
            .begin_login_for(Some("recovery".to_owned()), Some(target.clone()))
            .await
            .unwrap();
        assert_ne!(pending, slot);
        assert_eq!(
            app.claim(&pending, user, "staged").await.unwrap(),
            Claim::RecoveryStaged(target.clone())
        );
        assert_eq!(app.slot_of(user), Some(slot.clone()));
        let mut abandoned = asking(&pending_key(&pending), RemoveReason::AbandonedLogin);
        abandoned.attempt = Some("recovery".to_owned());
        let cleanup = app.begin_removal(&pending, &abandoned).await.unwrap();
        crate::account::erase(host.as_ref(), &pending, &cleanup, true)
            .await
            .unwrap();
        app.finish_cleanup(&pending, &cleanup).await.unwrap();
        assert_eq!(
            std::fs::read_to_string(&old_index).unwrap(),
            "index sentinel"
        );
        assert_eq!(
            app.accounts().into_iter().find(|s| s.slot == slot),
            Some(original)
        );

        let another = app
            .begin_login_for(Some("different".to_owned()), Some(target.clone()))
            .await
            .unwrap();
        let other_user = "@another:example.org";
        assert_eq!(
            app.claim(&another, other_user, "another-device")
                .await
                .unwrap(),
            Claim::Made
        );
        assert_eq!(app.slot_of(other_user), Some(another));
        assert_eq!(app.slot_of(user), Some(slot.clone()));

        report(&app, &slot, "replacement", Some(Attention::LoggedOut)).await;
        assert!(app.begin_login_for(None, Some(target)).await.is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_committed_recovery_keeps_the_destination_entry() {
        use dirac_protocol::accounts::ResumeLogin;

        let dir = temp_dir();
        let host = FlakyHost::new(&dir);
        let app = AppBackend::load(host.clone()).await.unwrap().app;
        let user = "@me:example.org";
        let slot = app.begin_login(None).await.unwrap();
        app.claim(&slot, user, "original").await.unwrap();
        app.set_label(user, Some("Work".to_owned())).await.unwrap();
        app.set_active(user).await.unwrap();
        report(&app, &slot, "original", Some(Attention::SoftLogout)).await;
        let original = app.accounts().into_iter().find(|s| s.slot == slot).unwrap();
        // As if its first login was an attempt's, and it was never opened.
        for entry in &mut app.state.lock().unwrap().registry.accounts {
            entry.attempt_token = Some("first".to_owned());
        }
        let target = ResumeLogin {
            slot: slot.clone(),
            sign_in: Some("original".to_owned()),
        };
        let pending = app
            .begin_login_for(Some("confirm".to_owned()), Some(target))
            .await
            .unwrap();
        app.claim(&pending, user, "replacement").await.unwrap();

        for (token, proof, mxid) in [
            ("canceled", "replacement", user),
            ("confirm", "other-attempt", user),
            ("confirm", "replacement", "@different:example.org"),
        ] {
            assert!(
                app.commit_takeover(&pending, token, proof, mxid)
                    .await
                    .is_err()
            );
        }
        let session = |sign_in: &str, staged: bool| {
            serde_json::json!({
                "homeserver": "https://example.org",
                "auth": {
                    "kind": "matrix",
                    "user_id": user,
                    "device_id": sign_in,
                    "access_token": "fixture",
                },
                "sign_in": sign_in,
                "stores": sign_in,
                "staged": staged,
            })
            .to_string()
        };
        let target_key = format!("session/{slot}");
        let source_key = format!("session/{pending}");
        host.save(&target_key, &session("original", false))
            .await
            .unwrap();
        host.save(&source_key, &session("replacement", true))
            .await
            .unwrap();
        let old_location = host.store_location(&slot, crate::host::Stores::Login("original"));
        std::fs::create_dir_all(&old_location).unwrap();
        let old_crypto = std::path::Path::new(&old_location).join("crypto.sqlite3");
        std::fs::write(&old_crypto, "old generation").unwrap();
        app.commit_takeover(&pending, "confirm", "replacement", user)
            .await
            .unwrap();
        let mut abandoned = asking(&pending_key(&pending), RemoveReason::AbandonedLogin);
        abandoned.attempt = Some("confirm".to_owned());
        assert!(app.begin_removal(&pending, &abandoned).await.is_err());
        assert_eq!(
            app.accounts().into_iter().find(|s| s.slot == slot),
            Some(original.clone())
        );
        assert!(app.begin_prune(&pending).await.unwrap().is_none());
        app.install_takeover(&slot).await.unwrap();
        let installed: serde_json::Value =
            serde_json::from_str(&host.load(&target_key).await.unwrap().unwrap()).unwrap();
        assert_eq!(installed["sign_in"], "replacement");
        assert_eq!(installed["stores"], "replacement");
        assert_ne!(installed["staged"], true);
        assert_eq!(host.load(&source_key).await.unwrap(), None);
        assert!(old_crypto.exists());
        let retired: serde_json::Value = serde_json::from_str(
            &host
                .load(&format!("retained-stores/{slot}"))
                .await
                .unwrap()
                .expect("the replaced login is listed"),
        )
        .unwrap();
        assert_eq!(retired["logins"][0]["stores"], "original");
        assert_eq!(retired["logins"][0]["userId"], user);
        assert_eq!(retired["logins"][0]["deviceId"], "original");
        assert_eq!(retired["logins"][0]["homeserver"], "https://example.org");
        assert_eq!(retired["logins"][0]["keeps"], "all");
        assert_eq!(app.slot_of(user), Some(slot.clone()));
        {
            let registry = app.state.lock().unwrap();
            assert_eq!(registry.registry.last_active.as_deref(), Some(user));
            assert_eq!(
                registry.registry.accounts[original.order as usize]
                    .label
                    .as_deref(),
                Some("Work")
            );
            assert_eq!(
                registry.registry.accounts[original.order as usize]
                    .attempt
                    .as_deref(),
                Some("replacement")
            );
            assert!(
                !registry
                    .registry
                    .accounts
                    .iter()
                    .any(|entry| entry.slot == pending)
            );
        }
        report(&app, &slot, "replacement", None).await;
        // The replacement is the user's, whoever began the first login.
        abandoned.account = pending_key(&slot);
        abandoned.attempt = Some("first".to_owned());
        let error = app
            .begin_removal(&slot, &abandoned)
            .await
            .expect_err("replaced");
        assert_eq!(error.code, ErrorCode::Conflict);
        let mut requested = asking(user, RemoveReason::User);
        requested.sign_in = Some("replacement".to_owned());
        let cleanup = app.begin_removal(&slot, &requested).await.unwrap();
        crate::account::erase(host.as_ref(), &slot, &cleanup, false)
            .await
            .unwrap();
        app.finish_cleanup(&slot, &cleanup).await.unwrap();
        assert!(
            !old_crypto.exists(),
            "full removal deletes the retained generation"
        );
        assert_eq!(host.load(&target_key).await.unwrap(), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn deleted_of(sign_in: &str) -> Cleanup {
        Cleanup {
            op: CleanupOp::Deleted,
            sign_in: Some(sign_in.to_owned()),
            stores: Some(sign_in.to_owned()),
            ends: Ends::Removed,
        }
    }

    fn shown(app: &AppBackend, slot: &str) -> Option<DeletionState> {
        app.accounts()
            .into_iter()
            .find(|s| s.slot == slot)
            .and_then(|s| s.deletion)
    }

    /// The removal of a deleted account is recorded with a note to tell the
    /// user, in the same change: a start after any stop still tells it,
    /// once, and a late confirmation that records nothing notes nothing.
    #[tokio::test]
    async fn a_deletion_recorded_for_removal_is_told_after_any_stop() {
        let dir = temp_dir();
        let host = FlakyHost::new(&dir);
        let app = AppBackend::load(host.clone()).await.unwrap().app;
        let user = "@me:example.org";
        let slot = app.begin_login(None).await.unwrap();
        app.claim(&slot, user, "first").await.unwrap();
        report(&app, &slot, "first", None).await;
        // Without a record, nothing is removed, and nothing told.
        assert!(app.begin_cleanup(&slot, deleted_of("first")).await.is_err());
        assert!(app.app_state().sessions_left.is_empty());
        app.deletion(
            &slot,
            DeletionChange::Asked {
                sign_in: "first".to_owned(),
                how: DeletionHow::App,
            },
        )
        .await
        .unwrap();
        app.begin_cleanup(&slot, deleted_of("first")).await.unwrap();
        let told = SessionLeft {
            user_id: Some(user.to_owned()),
            never_reached: false,
            deleted: true,
        };
        assert_eq!(app.app_state().sessions_left, vec![told.clone()]);
        // The app stops here, before anything else happened.
        let app = AppBackend::load(host.clone()).await.unwrap().app;
        assert_eq!(app.app_state().sessions_left, vec![told.clone()]);
        app.dismiss_sessions_left(std::slice::from_ref(&told))
            .await
            .unwrap();
        assert!(app.app_state().sessions_left.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The homeserver's confirmation of a deletion asked for with one
    /// sign-in, held back while a replacement sign-in of the same slot
    /// completed: the replacement, its entry and its session stay as they
    /// are, and nothing of them is recorded for removal.
    #[tokio::test]
    async fn a_late_confirmation_leaves_a_completed_replacement_alone() {
        use dirac_protocol::accounts::ResumeLogin;

        let dir = temp_dir();
        let host = FlakyHost::new(&dir);
        let app = AppBackend::load(host.clone()).await.unwrap().app;
        let user = "@me:example.org";
        let slot = app.begin_login(None).await.unwrap();
        app.claim(&slot, user, "original").await.unwrap();
        report(&app, &slot, "original", None).await;
        app.deletion(
            &slot,
            DeletionChange::Asked {
                sign_in: "original".to_owned(),
                how: DeletionHow::App,
            },
        )
        .await
        .unwrap();
        assert_eq!(shown(&app, &slot), Some(DeletionState::UnderWay));
        // Meanwhile the session expired, and the user logged in again.
        report(&app, &slot, "original", Some(Attention::SoftLogout)).await;
        let target = ResumeLogin {
            slot: slot.clone(),
            sign_in: Some("original".to_owned()),
        };
        let pending = app
            .begin_login_for(Some("confirm".to_owned()), Some(target))
            .await
            .unwrap();
        app.claim(&pending, user, "replacement").await.unwrap();
        let session = |sign_in: &str, staged: bool| {
            serde_json::json!({
                "homeserver": "https://example.org",
                "auth": {
                    "kind": "matrix",
                    "user_id": user,
                    "device_id": sign_in,
                    "access_token": "fixture",
                },
                "sign_in": sign_in,
                "stores": sign_in,
                "staged": staged,
            })
            .to_string()
        };
        let target_key = format!("session/{slot}");
        host.save(&target_key, &session("original", false))
            .await
            .unwrap();
        host.save(&format!("session/{pending}"), &session("replacement", true))
            .await
            .unwrap();
        app.commit_takeover(&pending, "confirm", "replacement", user)
            .await
            .unwrap();
        // While the replacement is being installed, the confirmation of the
        // old sign-in's deletion records nothing.
        let early = app
            .begin_cleanup(&slot, deleted_of("original"))
            .await
            .unwrap_err();
        assert_eq!(early.code, ErrorCode::Conflict);
        app.install_takeover(&slot).await.unwrap();
        report(&app, &slot, "replacement", None).await;
        // The record was of the replaced sign-in: it went with it.
        assert_eq!(shown(&app, &slot), None);

        // The confirmation comes now.
        let late = app
            .begin_cleanup(&slot, deleted_of("original"))
            .await
            .unwrap_err();
        assert_eq!(late.code, ErrorCode::Conflict);
        assert_eq!(app.cleanup_of(&slot), None);
        assert_eq!(app.slot_of(user), Some(slot.clone()));
        let listed = app.accounts().into_iter().find(|s| s.slot == slot).unwrap();
        assert_eq!(listed.sign_in.as_deref(), Some("replacement"));
        assert_eq!(listed.cleaning, None);
        let installed: serde_json::Value =
            serde_json::from_str(&host.load(&target_key).await.unwrap().unwrap()).unwrap();
        assert_eq!(installed["sign_in"], "replacement");
        // Nor after a restart.
        let again = AppBackend::load(host.clone()).await.unwrap();
        assert!(again.removing.is_empty());
        assert_eq!(again.app.cleanup_of(&slot), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A deletion asked for stays not known across restarts, whatever the
    /// session does meanwhile (it expired, it ended, the account could not
    /// start), and in every tab, until the homeserver refused it or the
    /// sign-in goes. Nothing of another sign-in changes it.
    #[tokio::test]
    async fn a_deletion_asked_for_is_not_known_after_a_restart_whatever_the_session_does() {
        let dir = temp_dir();
        let host = FlakyHost::new(&dir);
        let app = AppBackend::load(host.clone()).await.unwrap().app;
        let user = "@me:example.org";
        let slot = app.begin_login(None).await.unwrap();
        app.claim(&slot, user, "a").await.unwrap();
        report(&app, &slot, "a", None).await;
        // Nothing is recorded where nothing can be stored.
        host.fail_saving(Some(REGISTRY_KEY));
        let asked = DeletionChange::Asked {
            sign_in: "a".to_owned(),
            how: DeletionHow::App,
        };
        app.deletion(&slot, asked.clone()).await.unwrap_err();
        assert_eq!(shown(&app, &slot), None);
        host.fail_saving(None);
        // Nor for a sign-in the slot does not run.
        let other = DeletionChange::Asked {
            sign_in: "b".to_owned(),
            how: DeletionHow::App,
        };
        assert_eq!(
            app.deletion(&slot, other).await.unwrap_err().code,
            ErrorCode::Conflict
        );
        app.deletion(&slot, asked).await.unwrap();
        assert_eq!(shown(&app, &slot), Some(DeletionState::UnderWay));

        // Killed while it waited: the next start does not know.
        let app = AppBackend::load(host.clone()).await.unwrap().app;
        for attention in [
            None,
            Some(Attention::SoftLogout),
            Some(Attention::StartFailed),
            Some(Attention::LoggedOut),
        ] {
            report(&app, &slot, "a", attention).await;
            assert_eq!(
                shown(&app, &slot),
                Some(DeletionState::NotKnown),
                "{attention:?}"
            );
        }
        // Another sign-in's refusal changes nothing of it.
        app.deletion(
            &slot,
            DeletionChange::Refused {
                sign_in: "b".to_owned(),
                at: 1,
            },
        )
        .await
        .unwrap();
        assert_eq!(shown(&app, &slot), Some(DeletionState::NotKnown));
        // A confirmation that could not be recorded shows in this run only.
        app.deletion(
            &slot,
            DeletionChange::Confirmed {
                sign_in: "a".to_owned(),
            },
        )
        .await
        .unwrap();
        assert_eq!(shown(&app, &slot), Some(DeletionState::Confirmed));
        let app = AppBackend::load(host.clone()).await.unwrap().app;
        report(&app, &slot, "a", None).await;
        assert_eq!(shown(&app, &slot), Some(DeletionState::NotKnown));
        // The homeserver's refusal leaves it, until a later look settles
        // that very refusal.
        app.deletion(
            &slot,
            DeletionChange::Refused {
                sign_in: "a".to_owned(),
                at: 7,
            },
        )
        .await
        .unwrap();
        assert_eq!(shown(&app, &slot), Some(DeletionState::NotKnown));
        let settled = |ended_at| DeletionChange::Settled {
            sign_in: "a".to_owned(),
            ended_at,
        };
        app.deletion(&slot, settled(6)).await.unwrap();
        assert_eq!(shown(&app, &slot), Some(DeletionState::NotKnown));
        app.deletion(&slot, settled(7)).await.unwrap();
        assert_eq!(shown(&app, &slot), None);
        // The removal of a deletion nobody asked for is refused.
        assert_eq!(
            app.begin_cleanup(&slot, deleted_of("a"))
                .await
                .unwrap_err()
                .code,
            ErrorCode::Conflict
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A later attempt that comes to nothing (the password step canceled,
    /// the provider's page not opened again) leaves the record of an
    /// earlier one whose outcome is not known; one with nothing before it
    /// leaves none. A refusal settled later goes, a newer attempt is not
    /// taken away by the settling of an older refusal.
    #[tokio::test]
    async fn an_attempt_that_comes_to_nothing_leaves_the_earlier_record() {
        let dir = temp_dir();
        let host = FlakyHost::new(&dir);
        let app = AppBackend::load(host.clone()).await.unwrap().app;
        let slot = app.begin_login(None).await.unwrap();
        app.claim(&slot, "@me:example.org", "a").await.unwrap();
        report(&app, &slot, "a", None).await;
        let asked = |how| DeletionChange::Asked {
            sign_in: "a".to_owned(),
            how,
        };
        let nothing = || DeletionChange::CameToNothing {
            sign_in: "a".to_owned(),
        };
        // Nothing before it: nothing after it.
        app.deletion(&slot, asked(DeletionHow::App)).await.unwrap();
        app.deletion(&slot, nothing()).await.unwrap();
        assert_eq!(shown(&app, &slot), None);
        // An answer lost, then Ask Again with the password step canceled.
        app.deletion(&slot, asked(DeletionHow::App)).await.unwrap();
        app.deletion(
            &slot,
            DeletionChange::NotKnown {
                sign_in: "a".to_owned(),
                at: 3,
            },
        )
        .await
        .unwrap();
        app.deletion(&slot, asked(DeletionHow::App)).await.unwrap();
        app.deletion(&slot, nothing()).await.unwrap();
        assert_eq!(shown(&app, &slot), Some(DeletionState::NotKnown));
        let app = AppBackend::load(host.clone()).await.unwrap().app;
        report(&app, &slot, "a", None).await;
        assert_eq!(shown(&app, &slot), Some(DeletionState::NotKnown));
        // A refusal, and a newer attempt under way: settling the refusal
        // does not take the newer one away.
        app.deletion(&slot, asked(DeletionHow::App)).await.unwrap();
        app.deletion(
            &slot,
            DeletionChange::Refused {
                sign_in: "a".to_owned(),
                at: 5,
            },
        )
        .await
        .unwrap();
        app.deletion(&slot, asked(DeletionHow::App)).await.unwrap();
        app.deletion(
            &slot,
            DeletionChange::Settled {
                sign_in: "a".to_owned(),
                ended_at: 5,
            },
        )
        .await
        .unwrap();
        assert_eq!(shown(&app, &slot), Some(DeletionState::UnderWay));
        // ... and should it come to nothing, the refusal is what stays.
        app.deletion(&slot, nothing()).await.unwrap();
        assert_eq!(shown(&app, &slot), Some(DeletionState::NotKnown));

        // The provider's page: opened once, then not opened again.
        let page = AppBackend::load(host.clone()).await.unwrap().app;
        let other = page.begin_login(None).await.unwrap();
        page.claim(&other, "@you:example.org", "p").await.unwrap();
        report(&page, &other, "p", None).await;
        let opened = || DeletionChange::Asked {
            sign_in: "p".to_owned(),
            how: DeletionHow::Page,
        };
        let declined = || DeletionChange::CameToNothing {
            sign_in: "p".to_owned(),
        };
        page.deletion(&other, opened()).await.unwrap();
        page.deletion(&other, opened()).await.unwrap();
        page.deletion(&other, declined()).await.unwrap();
        assert_eq!(shown(&page, &other), Some(DeletionState::OnProviderPage));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Every record waits for its look from the time its attempt ended: a
    /// lost answer, the provider's page from its opening, a request the app
    /// stopped in from the start after it. A look that finds the session
    /// working takes that very record away; a record of an attempt under
    /// way again is left alone, and a start changes nothing of it.
    #[tokio::test]
    async fn every_record_is_settled_by_a_later_look() {
        let dir = temp_dir();
        let host = FlakyHost::new(&dir);
        let app = AppBackend::load(host.clone()).await.unwrap().app;
        let slot = app.begin_login(None).await.unwrap();
        app.claim(&slot, "@me:example.org", "a").await.unwrap();
        report(&app, &slot, "a", None).await;
        let asked = |how| DeletionChange::Asked {
            sign_in: "a".to_owned(),
            how,
        };
        let settled = |ended_at| DeletionChange::Settled {
            sign_in: "a".to_owned(),
            ended_at,
        };
        let waits = |at| DeletionChange::Waits {
            sign_in: "a".to_owned(),
            at,
        };
        let stored = || async {
            stored_deletion(host.as_ref(), &slot)
                .await
                .unwrap()
                .unwrap()
        };

        // A lost answer: settled by a look after the request ended.
        app.deletion(&slot, asked(DeletionHow::App)).await.unwrap();
        assert_eq!(stored().await.ended_at, None);
        // A start while the request is under way changes nothing of it.
        app.deletion(&slot, waits(2)).await.unwrap();
        assert_eq!(stored().await.ended_at, None);
        app.deletion(
            &slot,
            DeletionChange::NotKnown {
                sign_in: "a".to_owned(),
                at: 3,
            },
        )
        .await
        .unwrap();
        assert_eq!(stored().await.ended_at, Some(3));
        assert_eq!(stored().await.settles_after(), 10 * 60 * 1000);
        // A start keeps the time the request ended.
        app.deletion(&slot, waits(9)).await.unwrap();
        assert_eq!(stored().await.ended_at, Some(3));
        app.deletion(&slot, settled(2)).await.unwrap();
        assert_eq!(shown(&app, &slot), Some(DeletionState::NotKnown));
        app.deletion(&slot, settled(3)).await.unwrap();
        assert_eq!(shown(&app, &slot), None);

        // A request the app stopped in: from the start after it.
        app.deletion(&slot, asked(DeletionHow::App)).await.unwrap();
        let app = AppBackend::load(host.clone()).await.unwrap().app;
        report(&app, &slot, "a", None).await;
        assert_eq!(stored().await.ended_at, None);
        app.deletion(&slot, waits(20)).await.unwrap();
        assert_eq!(stored().await.ended_at, Some(20));
        app.deletion(&slot, settled(20)).await.unwrap();
        assert_eq!(shown(&app, &slot), None);

        // The provider's page: from its opening, for a day.
        let before = now_ms();
        app.deletion(&slot, asked(DeletionHow::Page)).await.unwrap();
        let page = stored().await;
        let opened = page.ended_at.unwrap();
        assert!(opened >= before, "{page:?}");
        assert_eq!(page.settles_after(), 24 * 60 * 60 * 1000);
        // Opened again meanwhile: the earlier opening settles nothing.
        app.deletion(&slot, asked(DeletionHow::App)).await.unwrap();
        app.deletion(&slot, settled(opened)).await.unwrap();
        assert_eq!(shown(&app, &slot), Some(DeletionState::UnderWay));
        app.deletion(
            &slot,
            DeletionChange::CameToNothing {
                sign_in: "a".to_owned(),
            },
        )
        .await
        .unwrap();
        assert_eq!(shown(&app, &slot), Some(DeletionState::OnProviderPage));
        app.deletion(&slot, settled(opened)).await.unwrap();
        assert_eq!(shown(&app, &slot), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A recorded cleanup of one sign-in is never finished over another
    /// sign-in's session that the slot stores: that one, its entry and its
    /// stores stay, and the cleanup is dropped, also at a start.
    #[tokio::test]
    async fn a_cleanup_is_not_finished_over_another_sign_in() {
        let dir = temp_dir();
        let host = FlakyHost::new(&dir);
        let app = AppBackend::load(host.clone()).await.unwrap().app;
        let user = "@me:example.org";
        let slot = app.begin_login(None).await.unwrap();
        app.claim(&slot, user, "a").await.unwrap();
        report(&app, &slot, "a", None).await;
        app.deletion(
            &slot,
            DeletionChange::Asked {
                sign_in: "a".to_owned(),
                how: DeletionHow::App,
            },
        )
        .await
        .unwrap();
        app.begin_cleanup(&slot, deleted_of("a")).await.unwrap();
        // However it came to be, the slot stores B's session now.
        let session = serde_json::json!({
            "homeserver": "https://example.org",
            "auth": {
                "kind": "matrix",
                "user_id": user,
                "device_id": "b",
                "access_token": "fixture",
            },
            "sign_in": "b",
            "stores": "b",
            "staged": false,
        })
        .to_string();
        host.save(&format!("session/{slot}"), &session)
            .await
            .unwrap();
        let app = AppBackend::load(host.clone()).await.unwrap().app;
        crate::account::erase(host.as_ref(), &slot, &deleted_of("a"), false)
            .await
            .unwrap();
        app.finish_cleanup(&slot, &deleted_of("a")).await.unwrap();
        assert!(
            app.accounts().iter().any(|s| s.slot == slot),
            "the entry of the slot stays"
        );
        assert_eq!(app.cleanup_of(&slot), None);
        assert_eq!(
            host.load(&format!("session/{slot}")).await.unwrap(),
            Some(session),
            "B's session stays"
        );
        let app = AppBackend::load(host.clone()).await.unwrap().app;
        assert!(app.accounts().iter().any(|s| s.slot == slot));
        assert!(
            app.unlisted_known().is_empty(),
            "nothing of the slot is swept"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// No page removes an account whose deletion is not resolved without
    /// saying that the user was told: whatever the page, the reason or the
    /// cleanup already recorded.
    #[tokio::test]
    async fn an_unresolved_deletion_is_removed_only_when_acknowledged() {
        let dir = temp_dir();
        let host = FlakyHost::new(&dir);
        let app = AppBackend::load(host.clone()).await.unwrap().app;
        let user = "@me:example.org";
        let slot = app.begin_login(None).await.unwrap();
        app.claim(&slot, user, "a").await.unwrap();
        report(&app, &slot, "a", None).await;
        app.deletion(
            &slot,
            DeletionChange::Asked {
                sign_in: "a".to_owned(),
                how: DeletionHow::App,
            },
        )
        .await
        .unwrap();
        app.deletion(
            &slot,
            DeletionChange::NotKnown {
                sign_in: "a".to_owned(),
                at: 3,
            },
        )
        .await
        .unwrap();
        let mut asked = asking(user, RemoveReason::User);
        asked.sign_in = Some("a".to_owned());
        assert_eq!(
            app.begin_removal(&slot, &asked).await.unwrap_err().code,
            ErrorCode::DeletionUnresolved
        );
        // A sign-out recorded meanwhile (by an older page, or one stopped
        // part way): its "Finish signing out" is refused the same way.
        app.begin_cleanup(
            &slot,
            Cleanup {
                op: CleanupOp::SignOut,
                sign_in: Some("a".to_owned()),
                stores: None,
                ends: Ends::Freed,
            },
        )
        .await
        .unwrap();
        assert_eq!(
            app.begin_removal(&slot, &asked).await.unwrap_err().code,
            ErrorCode::DeletionUnresolved
        );
        asked.deletion_acknowledged = Some(true);
        app.begin_removal(&slot, &asked).await.unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A sign-in whose stores were removed is listed as retired, for the
    /// page to delete what it kept of it, from the same change that removed
    /// it until the page says it did: across restarts too.
    #[tokio::test]
    async fn a_removed_sign_in_is_retired_until_the_page_is_done() {
        let dir = temp_dir();
        let host = FlakyHost::new(&dir);
        let app = AppBackend::load(host.clone()).await.unwrap().app;
        let user = "@me:example.org";
        let slot = app.begin_login(None).await.unwrap();
        app.claim(&slot, user, "a").await.unwrap();
        report(&app, &slot, "a", None).await;
        app.deletion(
            &slot,
            DeletionChange::Asked {
                sign_in: "a".to_owned(),
                how: DeletionHow::App,
            },
        )
        .await
        .unwrap();
        let cleanup = app.begin_cleanup(&slot, deleted_of("a")).await.unwrap();
        assert_eq!(shown(&app, &slot), Some(DeletionState::Confirmed));
        app.finish_cleanup(&slot, &cleanup).await.unwrap();
        let retired = vec![RetiredSignIn {
            account: user.to_owned(),
            sign_in: Some("a".to_owned()),
        }];
        assert_eq!(app.app_state().retired, retired);
        let app = AppBackend::load(host.clone()).await.unwrap().app;
        assert_eq!(app.app_state().retired, retired);
        app.dismiss_retired(&retired).await.unwrap();
        assert!(app.app_state().retired.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_signed_in_account_is_removed_only_for_who_may_ask() {
        let dir = temp_dir();
        let host = FlakyHost::new(&dir);
        let app = AppBackend::load(host.clone()).await.unwrap().app;
        let me = "@me:example.org";
        let slot = app.begin_login(None).await.unwrap();
        app.claim(&slot, me, "login").await.unwrap();
        report(&app, &slot, "now", None).await;
        let refused = |result: Result<Cleanup>| {
            let error = result.expect_err("refused");
            assert_eq!(error.code, ErrorCode::Conflict, "{}", error.message);
        };

        // No press at all, a press on another sign-in, a session the
        // homeserver did not end, an attempt that did not begin this login.
        refused(
            app.begin_removal(&slot, &asking(me, RemoveReason::User))
                .await,
        );
        let mut other = asking(me, RemoveReason::User);
        other.sign_in = Some("before".to_owned());
        refused(app.begin_removal(&slot, &other).await);
        let mut ended = asking(me, RemoveReason::SessionEnded);
        ended.sign_in = Some("now".to_owned());
        refused(app.begin_removal(&slot, &ended).await);
        let mut abandoned = asking(me, RemoveReason::AbandonedLogin);
        abandoned.attempt = Some("someone's".to_owned());
        refused(app.begin_removal(&slot, &abandoned).await);
        abandoned.attempt = None;
        refused(app.begin_removal(&slot, &abandoned).await);
        // A start that failed here is not a session the homeserver ended.
        report(&app, &slot, "now", Some(Attention::StartFailed)).await;
        refused(app.begin_removal(&slot, &ended).await);
        // Nothing of it changed.
        let listed = app.accounts().into_iter().find(|s| s.slot == slot).unwrap();
        assert_eq!(listed.cleaning, None);
        assert_eq!(app.slot_of(me), Some(slot.clone()));
        assert!(!app.state.lock().unwrap().removing.contains(&slot));

        // The homeserver ended it: the press on its screen removes it.
        report(&app, &slot, "now", Some(Attention::LoggedOut)).await;
        app.begin_removal(&slot, &ended).await.expect("removed");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn the_user_removes_the_sign_in_they_see() {
        let dir = temp_dir();
        let host = FlakyHost::new(&dir);
        let app = AppBackend::load(host.clone()).await.unwrap().app;
        let me = "@me:example.org";
        let slot = app.begin_login(None).await.unwrap();
        app.claim(&slot, me, "login").await.unwrap();
        report(&app, &slot, "now", Some(Attention::StartFailed)).await;
        let mut press = asking(me, RemoveReason::User);
        press.sign_in = Some("now".to_owned());
        app.begin_removal(&slot, &press).await.expect("removed");
        // A removal recorded already is finished for the user's press.
        app.begin_removal(&slot, &asking(me, RemoveReason::User))
            .await
            .expect("finished");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn an_attempt_removes_only_the_login_begun_for_it() {
        let dir = temp_dir();
        let host = FlakyHost::new(&dir);
        let app = AppBackend::load(host.clone()).await.unwrap().app;
        let mine = app.begin_login(Some("token".to_owned())).await.unwrap();
        let theirs = app.begin_login(None).await.unwrap();
        app.claim(&mine, "@new:example.org", "a").await.unwrap();
        app.claim(&theirs, "@me:example.org", "b").await.unwrap();
        report(&app, &theirs, "theirs", None).await;
        let mut abandoned = asking("@me:example.org", RemoveReason::AbandonedLogin);
        abandoned.attempt = Some("token".to_owned());
        let error = app
            .begin_removal(&theirs, &abandoned)
            .await
            .expect_err("not the attempt's");
        assert_eq!(error.code, ErrorCode::Conflict);
        abandoned.account = "@new:example.org".to_owned();
        app.begin_removal(&mine, &abandoned).await.expect("its own");
        // One that was opened meanwhile, in another window for example, is
        // the user's: it stays, also once another account is opened.
        let opened = app.begin_login(Some("token".to_owned())).await.unwrap();
        app.claim(&opened, "@opened:example.org", "c")
            .await
            .unwrap();
        app.set_active("@opened:example.org").await.unwrap();
        app.set_active("@me:example.org").await.unwrap();
        abandoned.account = pending_key(&opened);
        let error = app
            .begin_removal(&opened, &abandoned)
            .await
            .expect_err("opened");
        assert_eq!(error.code, ErrorCode::Conflict);
        assert_eq!(app.slot_of("@opened:example.org"), Some(opened));
        // So is one that somebody signed in to again, before it is shown: an
        // attempt whose removal failed may still ask for the first login.
        let first = app.begin_login(Some("a".to_owned())).await.unwrap();
        app.claim(&first, "@again:example.org", "d").await.unwrap();
        report(&app, &first, "d", None).await;
        let second = app.begin_login(Some("b".to_owned())).await.unwrap();
        assert!(matches!(
            app.claim(&second, "@again:example.org", "e").await.unwrap(),
            Claim::Existing { .. }
        ));
        abandoned.account = pending_key(&first);
        abandoned.attempt = Some("a".to_owned());
        let error = app
            .begin_removal(&first, &abandoned)
            .await
            .expect_err("signed in to again");
        assert_eq!(error.code, ErrorCode::Conflict);
        assert_eq!(app.slot_of("@again:example.org"), Some(first));
        // A blank login goes for anyone, as it holds nothing.
        let blank = app.begin_login(None).await.unwrap();
        app.begin_removal(&blank, &asking(&pending_key(&blank), RemoveReason::User))
            .await
            .expect("blank");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_second_login_of_a_user_switches_to_its_account() {
        let dir = temp_dir();
        let host = FlakyHost::new(&dir);
        let app = AppBackend::load(host.clone()).await.unwrap().app;
        let first = app.begin_login(None).await.unwrap();
        let second = app.begin_login(None).await.unwrap();
        let me = "@me:example.org";
        assert_eq!(app.claim(&first, me, "a").await.unwrap(), Claim::Made);
        let mut summary = app
            .accounts()
            .into_iter()
            .find(|s| s.slot == first)
            .unwrap();
        summary.phase = AccountPhase::Ready;
        summary.device_id = Some("FIRSTDEVICE".to_owned());
        app.update_summary(summary.clone()).await.unwrap();

        // The second slot stays a blank login; the login goes to the first.
        assert_eq!(
            app.claim(&second, me, "b").await.unwrap(),
            Claim::Existing {
                device_id: Some("FIRSTDEVICE".to_owned())
            }
        );
        assert_eq!(app.slot_of(me), Some(first.clone()));
        let blank = app
            .accounts()
            .into_iter()
            .find(|s| s.slot == second)
            .unwrap();
        assert_eq!(blank.phase, AccountPhase::Pending);

        // Not to an account whose session has ended, nor to one whose
        // sign-out stopped part way.
        for attention in [Attention::LoggedOut, Attention::TeardownUnfinished] {
            let mut ended = summary.clone();
            ended.phase = AccountPhase::Failed;
            ended.attention = Some(attention);
            app.update_summary(ended).await.unwrap();
            let refused = app.claim(&second, me, "c").await.unwrap_err();
            assert_eq!(refused.code, ErrorCode::Conflict);
            assert!(
                refused.message.contains("signed out"),
                "{}",
                refused.message
            );
        }

        // Nor to one being removed.
        app.update_summary(summary).await.unwrap();
        app.begin_cleanup(&first, Cleanup::removal()).await.unwrap();
        let refused = app.claim(&second, me, "d").await.unwrap_err();
        assert_eq!(refused.code, ErrorCode::Conflict);
        assert!(
            refused.message.contains("being removed"),
            "{}",
            refused.message
        );
        // Once it is gone, the user is free.
        app.finish_cleanup(&first, &Cleanup::removal())
            .await
            .unwrap();
        assert_eq!(app.claim(&second, me, "e").await.unwrap(), Claim::Made);
        assert_eq!(app.slot_of(me), Some(second));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Claims `@me` on a first slot that reports itself signed in, and
    /// opens a second, blank one.
    async fn signed_in_and_blank(app: &AppBackend) -> (String, String) {
        let first = app.begin_login(None).await.unwrap();
        let second = app.begin_login(None).await.unwrap();
        app.claim(&first, "@me:example.org", "a").await.unwrap();
        let mut summary = app
            .accounts()
            .into_iter()
            .find(|s| s.slot == first)
            .unwrap();
        summary.phase = AccountPhase::Ready;
        app.update_summary(summary).await.unwrap();
        (first, second)
    }

    /// A page that ran on the backend before keeps its client by the
    /// sign-in, which a new backend lists before the account reports it.
    #[tokio::test]
    async fn a_new_backend_lists_the_sign_in_of_an_account_yet_to_report() {
        let dir = temp_dir();
        let host = FlakyHost::new(&dir);
        let app = AppBackend::load(host.clone()).await.unwrap().app;
        let (first, second) = signed_in_and_blank(&app).await;
        drop(app);

        let app = AppBackend::load(host.clone()).await.unwrap().app;
        let listed = |slot: &str| app.accounts().into_iter().find(|s| s.slot == slot);
        let account = listed(&first).unwrap();
        assert_eq!(account.phase, AccountPhase::Restoring);
        assert_eq!(account.sign_in.as_deref(), Some("a"));
        assert!(listed(&second).is_none_or(|blank| blank.sign_in.is_none()));

        // Nor does the account's first report take it away, made before it
        // read its session.
        let mut early = account;
        early.sign_in = None;
        app.update_summary(early).await.unwrap();
        assert_eq!(listed(&first).unwrap().sign_in.as_deref(), Some("a"));
        let _ = std::fs::remove_dir_all(dir);
    }

    /// The user removes an account that has not started yet, by the sign-in
    /// the list shows for it.
    #[tokio::test]
    async fn an_account_yet_to_report_is_removed_by_its_listed_sign_in() {
        let dir = temp_dir();
        let host = FlakyHost::new(&dir);
        let app = AppBackend::load(host.clone()).await.unwrap().app;
        let (slot, _) = signed_in_and_blank(&app).await;
        drop(app);

        let app = AppBackend::load(host.clone()).await.unwrap().app;
        let mut press = asking("@me:example.org", RemoveReason::User);
        press.sign_in = Some("another".to_owned());
        assert!(app.begin_removal(&slot, &press).await.is_err());
        let listed = app.accounts().into_iter().find(|s| s.slot == slot);
        press.sign_in = listed.unwrap().sign_in;
        assert!(press.sign_in.is_some());
        app.begin_removal(&slot, &press).await.unwrap();
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_removal_that_starts_while_a_switch_waits_refuses_it() {
        let dir = temp_dir();
        let host = FlakyHost::new(&dir);
        let app = AppBackend::load(host.clone()).await.unwrap().app;
        let (first, second) = signed_in_and_blank(&app).await;

        // The switch waits for the registry, and the removal starts
        // meanwhile.
        let held = app.saving.lock().await;
        let claiming = tokio::spawn({
            let app = app.clone();
            let second = second.clone();
            async move { app.claim(&second, "@me:example.org", "b").await }
        });
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        let marking = tokio::spawn({
            let app = app.clone();
            let first = first.clone();
            async move { app.begin_cleanup(&first, Cleanup::removal()).await }
        });
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        drop(held);
        let refused = claiming.await.unwrap().expect_err("no switch to it");
        assert_eq!(refused.code, ErrorCode::Conflict);
        assert!(
            refused.message.contains("being removed"),
            "{}",
            refused.message
        );
        marking.await.unwrap().unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_removal_that_stopped_is_finished_at_the_next_start() {
        let dir = temp_dir();
        let host = FlakyHost::new(&dir);
        let app = AppBackend::load(host.clone()).await.unwrap().app;
        let (first, _) = signed_in_and_blank(&app).await;
        app.begin_cleanup(&first, Cleanup::removal()).await.unwrap();
        drop(app);

        // The process stopped before the entry was removed: the account is
        // not started again, as a login or otherwise, but finished.
        let Loaded {
            app,
            slots,
            removing,
            ..
        } = AppBackend::load(host.clone()).await.unwrap();
        assert_eq!(removing, vec![first.clone()]);
        assert!(!slots.contains(&first));
        let listed = app.accounts();
        assert_eq!(listed[0].attention, Some(Attention::TeardownUnfinished));
        let second = app.begin_login(None).await.unwrap();
        let refused = app
            .claim(&second, "@me:example.org", "c")
            .await
            .expect_err("no switch to it");
        assert!(
            refused.message.contains("being removed"),
            "{}",
            refused.message
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_blank_slot_being_removed_is_finished_never_pruned() {
        let dir = temp_dir();
        let host = FlakyHost::new(&dir);
        let app = AppBackend::load(host.clone()).await.unwrap().app;
        let blank = app.begin_login(None).await.unwrap();
        let unused = app.begin_login(None).await.unwrap();
        app.begin_cleanup(&blank, Cleanup::removal()).await.unwrap();
        drop(app);

        let Loaded {
            app,
            abandoned,
            removing,
            ..
        } = AppBackend::load(host.clone()).await.unwrap();
        assert_eq!(removing, vec![blank.clone()]);
        assert_eq!(abandoned, vec![unused.clone()]);
        assert_eq!(app.begin_prune(&blank).await.unwrap(), None);
        assert_eq!(app.slot_of(&pending_key(&blank)), Some(blank.clone()));
        // An unfinished login stays listed until the caller prunes it, and
        // while what it left is deleted.
        assert_eq!(app.slot_of(&pending_key(&unused)), Some(unused.clone()));
        let pruning = app.begin_prune(&unused).await.unwrap().expect("pruned");
        assert_eq!(pruning.op, CleanupOp::Prune);
        assert_eq!(app.slot_of(&pending_key(&unused)), Some(unused.clone()));
        assert_eq!(app.begin_prune(&unused).await.unwrap(), None);
        app.finish_cleanup(&unused, &pruning).await.unwrap();
        assert_eq!(app.slot_of(&pending_key(&unused)), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_account_removed_while_it_is_opened_is_not_opened() {
        let dir = temp_dir();
        let host = FlakyHost::new(&dir);
        let app = AppBackend::load(host.clone()).await.unwrap().app;
        let (first, _) = signed_in_and_blank(&app).await;

        // The removal waits for the registry first, and the switch after it.
        let held = app.saving.lock().await;
        let removing = tokio::spawn({
            let app = app.clone();
            let first = first.clone();
            async move {
                app.begin_cleanup(&first, Cleanup::removal()).await?;
                app.finish_cleanup(&first, &Cleanup::removal()).await
            }
        });
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        let opening = tokio::spawn({
            let app = app.clone();
            async move { app.set_active("@me:example.org").await }
        });
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        drop(held);
        removing.await.unwrap().unwrap();
        let refused = opening.await.unwrap().expect_err("it is gone");
        assert_eq!(refused.code, ErrorCode::NotFound);
        assert_eq!(app.app_state().last_active, None);
        assert!(app.app_state().sessions_left.is_empty());
        // A session left by a removal nobody waited on is kept to tell
        // until the UI dismisses it.
        let left = SessionLeft {
            user_id: Some("@me:example.org".to_owned()),
            never_reached: true,
            deleted: false,
        };
        app.note_session_left(left.clone()).await.unwrap();
        // Noted again (a deleted account whose removal stopped again), it
        // is told once.
        app.note_session_left(left.clone()).await.unwrap();
        let told = app.app_state().sessions_left;
        assert_eq!(told, vec![left.clone()]);
        // One noted after the UI read the state stays for the next look.
        let later = SessionLeft {
            user_id: Some("@later:example.org".to_owned()),
            never_reached: false,
            deleted: false,
        };
        app.note_session_left(later.clone()).await.unwrap();
        app.dismiss_sessions_left(&told).await.unwrap();
        assert_eq!(app.app_state().sessions_left, vec![later.clone()]);
        app.dismiss_sessions_left(&[later]).await.unwrap();
        assert!(app.app_state().sessions_left.is_empty());

        // Nor one whose removal has started.
        let (other, _) = signed_in_and_blank(&app).await;
        app.begin_cleanup(&other, Cleanup::removal()).await.unwrap();
        let refused = app.set_active("@me:example.org").await.unwrap_err();
        assert_eq!(refused.code, ErrorCode::NotFound);
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn sign_out_of(sign_in: &str) -> Cleanup {
        Cleanup {
            op: CleanupOp::SignOut,
            sign_in: Some(sign_in.to_owned()),
            stores: Some(format!("login-{sign_in}")),
            ends: Ends::Freed,
        }
    }

    #[tokio::test]
    async fn a_cleanup_keeps_logins_out_until_its_own_sign_in_finishes_it() {
        let dir = temp_dir();
        let host = FlakyHost::new(&dir);
        let app = AppBackend::load(host.clone()).await.unwrap().app;
        let (first, second) = signed_in_and_blank(&app).await;
        let me = "@me:example.org";

        // Recorded, and kept as the one in force when asked for again.
        let cleanup = sign_out_of("a");
        assert_eq!(
            app.begin_cleanup(&first, cleanup.clone()).await.unwrap(),
            cleanup
        );
        assert_eq!(
            app.begin_cleanup(&first, sign_out_of("b")).await.unwrap(),
            cleanup
        );
        assert_eq!(
            stored_cleanup(host.as_ref(), &first).await.unwrap(),
            Some(cleanup.clone())
        );
        // No login claims the slot meanwhile, nor switches to it.
        let refused = app.claim(&first, me, "c").await.unwrap_err();
        assert_eq!(refused.code, ErrorCode::Conflict);
        assert!(refused.message.contains("still removing data"));

        // A start goes on with it in the account itself, which is started.
        drop(app);
        let Loaded {
            app,
            slots,
            removing,
            abandoned,
        } = AppBackend::load(host.clone()).await.unwrap();
        assert!(slots.contains(&first));
        assert!(removing.is_empty() && !abandoned.contains(&first));
        assert_eq!(
            app.accounts()
                .into_iter()
                .find(|s| s.slot == first)
                .unwrap()
                .attention,
            Some(Attention::TeardownUnfinished)
        );

        // Only the cleanup of its own sign-in is finished.
        app.finish_cleanup(&first, &sign_out_of("b")).await.unwrap();
        assert_eq!(app.cleanup_of(&first), Some(cleanup.clone()));
        app.finish_cleanup(&first, &cleanup).await.unwrap();
        assert_eq!(app.cleanup_of(&first), None);
        assert_eq!(stored_cleanup(host.as_ref(), &first).await.unwrap(), None);
        // The slot is a blank login, and the user is free.
        assert_eq!(app.slot_of(me), None);
        assert_eq!(app.slot_of(&pending_key(&first)), Some(first.clone()));
        assert_eq!(app.claim(&second, me, "d").await.unwrap(), Claim::Made);

        // A removal asked for over a cleanup ends it with the slot gone.
        app.begin_cleanup(&second, sign_out_of("d")).await.unwrap();
        let removal = app
            .begin_cleanup(&second, Cleanup::removal())
            .await
            .unwrap();
        assert_eq!(removal.sign_in.as_deref(), Some("d"));
        assert_eq!(removal.ends, Ends::Removed);
        app.finish_cleanup(&second, &removal).await.unwrap();
        assert_eq!(app.slot_of(&pending_key(&second)), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The account list shows a recorded cleanup whatever the account
    /// reports: under way while it runs, unfinished once it stopped.
    #[tokio::test]
    async fn a_cleanup_shows_in_the_list_whatever_the_account_reports() {
        let dir = temp_dir();
        let host = FlakyHost::new(&dir);
        let app = AppBackend::load(host.clone()).await.unwrap().app;
        let (first, _) = signed_in_and_blank(&app).await;
        let listed = |app: &AppBackend| {
            app.accounts()
                .into_iter()
                .find(|s| s.slot == first)
                .unwrap()
        };
        assert_eq!(listed(&app).cleaning, None);

        app.begin_cleanup(&first, sign_out_of("a")).await.unwrap();
        let running = listed(&app);
        assert_eq!(
            running.cleaning,
            Some(Cleaning {
                removing: false,
                running: true,
                deleted: false,
            })
        );
        // Still as the account reports itself while it signs out.
        assert_eq!(running.phase, AccountPhase::Ready);

        // The account says it stopped part way.
        let mut stopped = running.clone();
        stopped.cleaning = Some(Cleaning {
            removing: false,
            running: false,
            deleted: false,
        });
        app.update_summary(stopped).await.unwrap();
        let unfinished = listed(&app);
        assert_eq!(unfinished.phase, AccountPhase::Failed);
        assert_eq!(unfinished.attention, Some(Attention::TeardownUnfinished));
        // A report of a session running cannot hide it.
        let mut ready = running.clone();
        ready.cleaning = None;
        ready.attention = None;
        app.update_summary(ready.clone()).await.unwrap();
        assert_eq!(listed(&app).attention, Some(Attention::TeardownUnfinished));
        // Nor can one make a cleanup up.
        let second = app.begin_login(None).await.unwrap();
        let mut made_up = ready;
        made_up.slot = second.clone();
        made_up.cleaning = Some(Cleaning {
            removing: true,
            running: true,
            deleted: false,
        });
        app.update_summary(made_up).await.unwrap();
        let listed_second = app
            .accounts()
            .into_iter()
            .find(|s| s.slot == second)
            .unwrap();
        assert_eq!(listed_second.cleaning, None);

        // Tried again: under way, with the slot going.
        app.begin_cleanup(&first, Cleanup::removal()).await.unwrap();
        assert_eq!(
            listed(&app).cleaning,
            Some(Cleaning {
                removing: true,
                running: true,
                deleted: false,
            })
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_registry_stored_despite_an_error_is_taken_as_stored() {
        let dir = temp_dir();
        let host = FlakyHost::new(&dir);
        let app = AppBackend::load(host.clone()).await.unwrap().app;
        let (first, second) = signed_in_and_blank(&app).await;

        // Written, then the sync failed: what the next run reads holds it,
        // so it is recorded.
        host.fail_after_saving(Some(REGISTRY_KEY));
        app.begin_cleanup(&first, sign_out_of("a")).await.unwrap();
        host.fail_after_saving(None);
        assert!(app.cleanup_of(&first).is_some());
        assert!(
            stored_cleanup(host.as_ref(), &first)
                .await
                .unwrap()
                .is_some()
        );

        // Not written: nothing is recorded, and nothing claims otherwise.
        host.fail_saving(Some(REGISTRY_KEY));
        app.begin_cleanup(&second, sign_out_of("b"))
            .await
            .expect_err("not stored");
        host.fail_saving(None);
        assert_eq!(app.cleanup_of(&second), None);
        assert_eq!(stored_cleanup(host.as_ref(), &second).await.unwrap(), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn only_the_login_that_claimed_a_user_gives_it_up() {
        let dir = temp_dir();
        let host = FlakyHost::new(&dir);
        let app = AppBackend::load(host.clone()).await.unwrap().app;
        let slot = app.begin_login(None).await.unwrap();
        app.claim(&slot, "@me:example.org", "first").await.unwrap();
        // A second login on the slot replaced the claim; the first gives
        // up what it no longer has.
        app.claim(&slot, "@other:example.org", "second")
            .await
            .unwrap();
        app.release(&slot, Some("first")).await.unwrap();
        assert_eq!(app.slot_of("@other:example.org"), Some(slot.clone()));
        app.release(&slot, Some("second")).await.unwrap();
        assert_eq!(app.slot_of("@other:example.org"), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_user_listed_twice_keeps_both_stores() {
        let dir = temp_dir();
        let host = FlakyHost::new(&dir);
        let entry = |slot: &str, user_id: Option<&str>| Entry {
            user_id: user_id.map(str::to_owned),
            ..Entry::new(slot.to_owned())
        };
        let registry = Registry {
            accounts: vec![
                entry("one", Some("@me:example.org")),
                entry("two", Some("@me:example.org")),
                entry("three", None),
            ],
            last_active: None,
            unended: Vec::new(),
            sessions_left: Vec::new(),
            known_slots: Vec::new(),
            retired: Vec::new(),
            push: None,
        };
        host.save(REGISTRY_KEY, &serde_json::to_string(&registry).unwrap())
            .await
            .unwrap();

        let Loaded {
            app,
            slots,
            abandoned,
            ..
        } = AppBackend::load(host.clone()).await.unwrap();
        // Neither copy is thrown away: the second is set aside, to start
        // signed out until the user removes it.
        assert_eq!(slots, vec!["one".to_owned(), "two".to_owned()]);
        assert_eq!(abandoned, vec!["three".to_owned()]);
        assert_eq!(app.slot_of("@me:example.org"), Some("one".to_owned()));
        assert_eq!(
            host.load(&crate::account::stranded_key("two"))
                .await
                .unwrap(),
            Some("@me:example.org".to_owned())
        );
        let accounts = app.accounts();
        assert_eq!(accounts[1].account, pending_key("two"));
        assert_eq!(accounts[1].user_id.as_deref(), Some("@me:example.org"));
        assert_eq!(accounts[1].phase, AccountPhase::Failed);
        assert_eq!(app.slot_of(&pending_key("two")), Some("two".to_owned()));

        // As read again on the next run.
        drop(app);
        let Loaded { app, slots, .. } = AppBackend::load(host.clone()).await.unwrap();
        assert_eq!(slots, vec!["one".to_owned(), "two".to_owned()]);
        assert_eq!(app.slot_of("@me:example.org"), Some("one".to_owned()));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A change to the registry is seen only once it is stored: a list
    /// taken while it is written still shows what is stored.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_registry_change_is_not_shown_before_it_is_stored() {
        let dir = temp_dir();
        let host = FlakyHost::new(&dir);
        let app = Arc::new(AppBackend::load(host.clone()).await.unwrap().app);
        let (first, _) = signed_in_and_blank(&app).await;

        let gate = host.gate_saving(REGISTRY_KEY);
        let cleaning = {
            let (app, first) = (app.clone(), first.clone());
            tokio::spawn(async move { app.begin_cleanup(&first, sign_out_of("a")).await })
        };
        gate.arrived.notified().await;
        let listed = app
            .accounts()
            .into_iter()
            .find(|s| s.slot == first)
            .unwrap();
        assert!(listed.cleaning.is_none(), "shown before it was stored");
        assert_eq!(app.cleanup_of(&first), None);
        gate.open.close();
        cleaning.await.unwrap().expect("recorded");
        assert!(app.cleanup_of(&first).is_some());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A login whose prune could not be recorded is never used: it shows
    /// as a cleanup that stopped part way, until a removal records it.
    #[tokio::test]
    async fn a_login_whose_prune_was_not_recorded_shows_as_unfinished() {
        let dir = temp_dir();
        let host = FlakyHost::new(&dir);
        let app = AppBackend::load(host.clone()).await.unwrap().app;
        let slot = app.begin_login(None).await.unwrap();
        app.block(&slot);
        let listed = app.accounts().into_iter().find(|s| s.slot == slot).unwrap();
        assert_eq!(listed.phase, AccountPhase::Failed);
        assert_eq!(listed.attention, Some(Attention::TeardownUnfinished));
        assert!(listed.cleaning.is_some_and(|c| c.removing && !c.running));

        app.begin_cleanup(&slot, Cleanup::removal()).await.unwrap();
        let listed = app.accounts().into_iter().find(|s| s.slot == slot).unwrap();
        assert!(listed.cleaning.is_some_and(|c| c.removing));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// What the registry made and no longer lists is left over, for the
    /// sweep; a slot it never made is never taken as its own.
    #[tokio::test]
    async fn only_slots_the_registry_made_and_let_go_are_swept() {
        let dir = temp_dir();
        let host = FlakyHost::new(&dir);
        let app = AppBackend::load(host.clone()).await.unwrap().app;
        let (first, second) = signed_in_and_blank(&app).await;
        assert!(app.unlisted_known().is_empty());

        let removal = app.begin_cleanup(&first, Cleanup::removal()).await.unwrap();
        assert!(app.unlisted_known().is_empty(), "swept while being removed");
        app.finish_cleanup(&first, &removal).await.unwrap();
        assert_eq!(app.unlisted_known(), vec![first.clone()]);
        assert!(app.knows(&second));
        assert!(!app.knows("abcdefghijklmnop"));

        // Kept across a restart, until nothing of it is left.
        let app = AppBackend::load(host.clone()).await.unwrap().app;
        assert_eq!(app.unlisted_known(), vec![first.clone()]);
        app.forget_known(&first).await.unwrap();
        assert!(app.unlisted_known().is_empty());
        assert!(!app.knows(&first));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
