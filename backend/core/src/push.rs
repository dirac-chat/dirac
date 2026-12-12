//! Pushes: what a push delivered to this device names, and what handling
//! it came to (`Backend::push`).
//!
//! Each account keeps one pusher on its homeserver with this device's push
//! token (`push.setToken`): `kind: http`, the app's ID, the token as its
//! `pushkey`, `format: event_id_only`, and in its `data` a random tag of
//! the account's own on this install, which the gateway hands back with
//! every push and which is all that names the account in one.

use dirac_protocol::BackendError;

/// The push gateway's notify URL: where the homeserver posts each push of
/// a pusher, unless a test build names a gateway of its own.
pub const GATEWAY_URL: &str = "https://push.dirac.chat/_matrix/push/v1/notify";

/// One push, as the gateway handed it over.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Push {
    /// The tag of the pusher it came through: names the account.
    pub tag: String,
    /// The room of the event, when the push names one.
    pub room_id: Option<String>,
    /// The event it is for; absent from a push that only updates the count,
    /// and, with the count, from one that asks this device to look for a
    /// verification request of another device of the account
    /// (`verification::wake`).
    pub event_id: Option<String>,
    /// The homeserver's count of what the account has unread (the push's
    /// `counts.unread`), when the push has `counts`: the spec leaves a zero
    /// out, so `counts` without `unread` is `Some(0)`. `Some(0)` says that
    /// everything was read, here or elsewhere; more, without an event, that
    /// the count changed, which a read of one room elsewhere does.
    pub unread: Option<u64>,
    /// Whether it arrived at high priority.
    pub high_priority: bool,
}

/// How long `Backend::push` takes at most for one push, from the call:
/// within the Android handoff's own 45 seconds.
pub const PUSH_BUDGET: std::time::Duration = std::time::Duration::from_secs(40);

/// What handling a push came to. Only `Notified`, `Cleared`, `Nothing` and
/// `UnknownAccount` mean the push is done with; after `Failed` it is handed
/// over again later.
#[derive(Clone, Debug, PartialEq)]
pub enum PushOutcome {
    /// A notification went out on the account's `notifications` stream, and
    /// a notifier acknowledged it.
    Notified,
    /// The account has nothing unread: its notifications go
    /// (`readElsewhere`), and a notifier acknowledged that.
    Cleared,
    /// Nothing to show: the event does not notify by this device's rules,
    /// was read already, or a notifier acknowledged it already (from the
    /// sync, or an earlier push).
    Nothing,
    /// No account on this device has the push's tag (one signed out, or a
    /// pusher left behind by an earlier install).
    UnknownAccount,
    /// Not handled: the event could not be fetched in time, nothing
    /// acknowledged what went out, the account was not restored, or the push
    /// could not be read. Hand the push over again later.
    Failed(BackendError),
}

/// The rooms a catch-up looks at (`Backend::catch_up_within`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CatchUpRooms {
    /// Every room of the account.
    Every,
    /// These rooms, each with how many of its alerts collapsed; one with
    /// none asks nothing. A catch-up judges a room's newest messages, as
    /// many as its conversation shows.
    Named(Vec<(String, u32)>),
}

/// How many alerts of one room a catch-up announces at most: what a
/// conversation notification on Android shows.
pub const CATCH_UP_PER_ROOM: u32 = 25;
