//! The app level: the registry of accounts on this device, and the
//! `accounts` stream the switcher reads.
//!
//! The registry only records which accounts exist, in what order and under
//! what label. Each account keeps its own session and reports its summary
//! here; whoever composes the backend (one process on native, a worker per
//! account on the web) creates and removes the accounts themselves.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};

use dirac_protocol::{
    BackendError, ErrorCode, Hello, HelloParams, PROTOCOL_VERSION,
    accounts::{AccountPhase, AccountSummary, AppState, UnreadTotals},
    session::SyncState,
};
use serde::{Deserialize, Serialize};
use tokio::sync::watch;

use crate::{
    conn::Emitter,
    error::{Context, Result},
    host::Host,
    util::{KeyedDiffer, random_id},
};

const REGISTRY_KEY: &str = "registry";

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct Registry {
    /// In switcher order.
    accounts: Vec<Entry>,
    last_active: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Entry {
    slot: String,
    /// Absent until the account has logged in.
    user_id: Option<String>,
    label: Option<String>,
}

struct State {
    registry: Registry,
    /// What each account last reported, by slot.
    summaries: HashMap<String, AccountSummary>,
}

pub struct AppBackend {
    host: Arc<dyn Host>,
    state: Mutex<State>,
    /// Bumped on every change, to wake the `accounts` streams.
    changed: watch::Sender<u64>,
    /// Keeps registry writes in the order they were made.
    saving: tokio::sync::Mutex<()>,
}

/// The key commands and streams name a pending account by.
pub fn pending_key(slot: &str) -> String {
    format!("pending:{slot}")
}

impl AppBackend {
    /// Loads the registry. Returns the slots of the accounts to start, and
    /// those of logins that were never finished, whose leftovers the caller
    /// deletes.
    pub async fn load(host: Arc<dyn Host>) -> Result<(Arc<Self>, Vec<String>, Vec<String>)> {
        let mut registry: Registry = match host
            .load(REGISTRY_KEY)
            .await
            .context("reading the account registry")?
        {
            Some(json) => serde_json::from_str(&json).context("reading the account registry")?,
            None => Registry::default(),
        };
        let (kept, abandoned): (Vec<_>, Vec<_>) = registry
            .accounts
            .drain(..)
            .partition(|entry| entry.user_id.is_some());
        registry.accounts = kept;
        let slots = registry.accounts.iter().map(|e| e.slot.clone()).collect();
        let abandoned: Vec<String> = abandoned.into_iter().map(|e| e.slot).collect();

        let app = Arc::new(Self {
            host,
            state: Mutex::new(State {
                registry,
                summaries: HashMap::new(),
            }),
            changed: watch::channel(0).0,
            saving: tokio::sync::Mutex::new(()),
        });
        if !abandoned.is_empty() {
            app.save().await?;
        }
        Ok((app, slots, abandoned))
    }

    async fn save(&self) -> Result<()> {
        let _order = self.saving.lock().await;
        let json = serde_json::to_string(&self.state.lock().unwrap().registry)
            .context("storing the account registry")?;
        self.host
            .save(REGISTRY_KEY, &json)
            .await
            .context("storing the account registry")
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
        AppState {
            last_active: self.state.lock().unwrap().registry.last_active.clone(),
        }
    }

    /// The slot behind an account key: an MXID, or a pending key. An MXID
    /// names one slot at most (see `claim`).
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

    /// Records that a slot is signed in as `user_id`, before it starts on
    /// the new session. Refused while another account on this device is that
    /// user, whether its session is live or has ended: an MXID is the key
    /// of one account only.
    pub async fn claim(&self, slot: &str, user_id: &str) -> Result<()> {
        {
            let mut state = self.state.lock().unwrap();
            let entries = &mut state.registry.accounts;
            if entries
                .iter()
                .any(|e| e.slot != slot && e.user_id.as_deref() == Some(user_id))
            {
                return Err(BackendError::new(
                    ErrorCode::Conflict,
                    format!("{user_id} is already signed in on this device"),
                ));
            }
            let Some(entry) = entries.iter_mut().find(|e| e.slot == slot) else {
                return Err(BackendError::not_found("no such account"));
            };
            entry.user_id = Some(user_id.to_owned());
        }
        self.save().await?;
        self.notify();
        Ok(())
    }

    /// Gives a slot's user up: its login did not go through after all, or
    /// it logged out. The slot is a blank login again.
    pub async fn release(&self, slot: &str) -> Result<()> {
        {
            let mut state = self.state.lock().unwrap();
            let registry = &mut state.registry;
            let Some(user_id) = registry
                .accounts
                .iter_mut()
                .find(|e| e.slot == slot)
                .and_then(|e| e.user_id.take())
            else {
                return Ok(());
            };
            if registry.last_active.as_deref() == Some(&user_id) {
                registry.last_active = None;
            }
        }
        self.save().await?;
        self.notify();
        Ok(())
    }

    /// Registers a new, empty account and returns its slot.
    pub async fn begin_login(&self) -> Result<String> {
        let slot = random_id();
        self.state.lock().unwrap().registry.accounts.push(Entry {
            slot: slot.clone(),
            user_id: None,
            label: None,
        });
        self.save().await?;
        self.notify();
        Ok(slot)
    }

    /// Forgets an account. The caller wipes the account itself first.
    pub async fn remove(&self, slot: &str) -> Result<()> {
        {
            let mut state = self.state.lock().unwrap();
            let removed = state
                .registry
                .accounts
                .iter()
                .find(|e| e.slot == slot)
                .and_then(|e| e.user_id.clone());
            state.registry.accounts.retain(|e| e.slot != slot);
            state.summaries.remove(slot);
            if removed.is_some() && state.registry.last_active == removed {
                state.registry.last_active = None;
            }
        }
        self.save().await?;
        self.notify();
        Ok(())
    }

    pub async fn reorder(&self, accounts: &[String]) -> Result<()> {
        {
            let mut state = self.state.lock().unwrap();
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
            state.registry.accounts.sort_by_key(position);
        }
        self.save().await?;
        self.notify();
        Ok(())
    }

    pub async fn set_label(&self, account: &str, label: Option<String>) -> Result<()> {
        let slot = self
            .slot_of(account)
            .ok_or_else(|| BackendError::not_found("no such account"))?;
        {
            let mut state = self.state.lock().unwrap();
            if let Some(entry) = state.registry.accounts.iter_mut().find(|e| e.slot == slot) {
                entry.label = label.filter(|l| !l.trim().is_empty());
            }
        }
        self.save().await?;
        self.notify();
        Ok(())
    }

    pub async fn set_active(&self, account: &str) -> Result<()> {
        if self.slot_of(account).is_none() {
            return Err(BackendError::not_found("no such account"));
        }
        self.state.lock().unwrap().registry.last_active = Some(account.to_owned());
        self.save().await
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
                let mut summary = state
                    .summaries
                    .get(&entry.slot)
                    .cloned()
                    .unwrap_or_else(|| AccountSummary {
                        account: String::new(),
                        slot: entry.slot.clone(),
                        phase: if entry.user_id.is_some() {
                            AccountPhase::Restoring
                        } else {
                            AccountPhase::Pending
                        },
                        user_id: entry.user_id.clone(),
                        device_id: None,
                        homeserver: None,
                        display_name: None,
                        avatar_url: None,
                        label: None,
                        order: 0,
                        sync: SyncState::Idle,
                        unread: UnreadTotals::default(),
                        attention: None,
                    });
                // The registry decides the key, the label and the position.
                summary.account = entry
                    .user_id
                    .clone()
                    .unwrap_or_else(|| pending_key(&entry.slot));
                summary.label = entry.label.clone();
                summary.order = order as u32;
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

#[cfg_attr(target_family = "wasm", matrix_sdk::async_trait(?Send))]
#[cfg_attr(not(target_family = "wasm"), matrix_sdk::async_trait)]
impl crate::account::Claims for AppBackend {
    async fn claim(&self, slot: &str, user_id: &str) -> Result<()> {
        AppBackend::claim(self, slot, user_id).await
    }

    async fn release(&self, slot: &str) -> Result<()> {
        AppBackend::release(self, slot).await
    }
}
