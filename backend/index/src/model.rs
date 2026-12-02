//! What goes into the index and what the index is asked: plain data, so
//! that the store can run in the backend's own process or in a worker of
//! its own (the web) with the same calls.

use dirac_protocol::{
    Json,
    search::{
        EmojiAlias, EmojiParams, IndexState, MessageParams, SearchFilter, SearchHit, SearchPage,
        SearchParams, SuggestParams,
    },
};
use serde::{Deserialize, Serialize};

/// What a message says, as the index keeps it: for an edited message, its
/// latest edit's.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Body {
    /// The content to show for the message.
    pub content: Json,
    /// The text that is searched: what a reader sees of the message.
    pub text: String,
    pub msgtype: Option<String>,
    /// The users the message mentions by its `m.mentions`.
    pub mentioned: Vec<String>,
    /// It mentions this account.
    pub mentions_me: bool,
    /// It mentions the whole room.
    pub mentions_room: bool,
    /// The domains of the links in its text, lowercase.
    pub domains: Vec<String>,
    /// It has a link in its text.
    pub has_url: bool,
}

/// What kind of event a message is.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MessageKind {
    Message,
    Sticker,
    Poll,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Message {
    pub event_id: String,
    pub room_id: String,
    pub sender: String,
    pub ts: u64,
    /// The event's type, as sent.
    pub event_type: String,
    pub kind: MessageKind,
    pub thread_root: Option<String>,
    pub reply_to: Option<String>,
    pub body: Body,
}

/// A reaction to a message.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Reaction {
    pub event_id: String,
    pub room_id: String,
    pub target: String,
    pub sender: String,
    pub ts: u64,
    /// The key, an emoji in composed form or an `mxc://` address.
    pub key: String,
    /// The shortcode a custom emoji was sent with.
    pub shortcode: Option<String>,
}

/// A replacement of a message's content (`m.replace`). It counts only from
/// the message's own sender; the latest one counts.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Edit {
    pub event_id: String,
    pub room_id: String,
    pub target: String,
    pub sender: String,
    pub ts: u64,
    /// The new content (`m.new_content`), read like a message's.
    pub body: Body,
}

/// An event this device cannot read yet, kept to read again when its key
/// arrives.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Sealed {
    pub event_id: String,
    pub room_id: String,
    /// The Megolm session its key belongs to.
    pub session_id: String,
    pub ts: u64,
    /// The event as received, JSON.
    pub raw: String,
}

/// One thing that happened in a room.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Change {
    Message(Message),
    Reaction(Reaction),
    Edit(Edit),
    /// `event_id` was redacted (by an event, or the homeserver handed it
    /// over redacted): whatever the index has of it goes, and stays gone.
    Redaction {
        room_id: String,
        event_id: String,
    },
    Sealed(Sealed),
    /// A sealed event that will never be read: its room is gone, or it
    /// turned out to be nothing the index takes.
    Unsealed {
        event_id: String,
    },
}

/// Where fetching a room's history got to, saved with what the page held.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Progress {
    /// The walk back through a picked room's history.
    Back {
        room_id: String,
        /// Where the next page starts; `None` with `done`.
        token: Option<String>,
        done: bool,
        /// The job's epoch (see [`Job`]).
        #[serde(default)]
        epoch: u64,
    },
    /// A stretch of a room that a sync skipped, being filled.
    Gap {
        id: i64,
        token: Option<String>,
        done: bool,
        #[serde(default)]
        epoch: u64,
    },
}

/// The newest event the index knows of a picked room, from where a stretch
/// a sync skips is filled back to.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Head {
    pub room_id: String,
    pub event_id: String,
    pub ts: u64,
}

/// A stretch of history to fetch. `epoch` is the index's when it handed
/// the job out: a pick, a forgotten or left room, a reset or turning
/// indexing off moves it on, and a page of a job from an earlier epoch is
/// not written (`Progress`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Job {
    Back {
        room_id: String,
        /// `None` for the first page, from the room's newest event.
        token: Option<String>,
        #[serde(default)]
        epoch: u64,
    },
    Gap {
        id: i64,
        room_id: String,
        /// `None` from the room's newest event.
        token: Option<String>,
        /// The event to stop at: the newest the index had before.
        stop_event: String,
        stop_ts: u64,
        #[serde(default)]
        epoch: u64,
    },
}

/// How far before the head of a room a stretch to fill may reach before it
/// is taken as filled, for a homeserver whose clock is behind: milliseconds.
pub const CLOCK_MARGIN: u64 = 5 * 60 * 1000;

/// Whether, walking back through a stretch to fill, `ts` lies before its end
/// at `stop_ts` (with room for a homeserver whose clock is behind).
pub fn before_stop(ts: u64, stop_ts: u64) -> bool {
    ts.saturating_add(CLOCK_MARGIN) < stop_ts
}

/// A request to the index.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Op {
    /// Whether indexing is on, and the state of the rooms.
    State,
    SetEnabled(bool),
    /// Sets whether indexing is on unless a choice was made already: for
    /// the app's stored choice, which a new index takes before it indexes
    /// anything.
    SetDefault(bool),
    /// Writes what happened, all of it or, for a page of a job that was
    /// called off since, none. Only redactions are written for a room the
    /// account left, or while indexing is off.
    Apply {
        changes: Vec<Change>,
        /// Heads of picked rooms that move forward.
        heads: Vec<Head>,
        progress: Option<Progress>,
        /// Rooms the sync says the account is in: a room left before and
        /// joined again takes changes again.
        #[serde(default)]
        joined: Vec<String>,
    },
    /// The rooms picked for their history.
    Picked,
    Pick {
        room_id: String,
        picked: bool,
    },
    Forget {
        room_id: String,
    },
    /// The account left the room: it is no longer picked, and takes no
    /// more changes. What is indexed of it stays unless `forget`, which
    /// deletes it.
    Leave {
        room_id: String,
        forget: bool,
    },
    Reset {
        keep_picks: bool,
    },
    /// Records that a sync skipped part of a picked room: what lies between
    /// its head and `token` (or the room's newest event) is fetched.
    AddGap {
        room_id: String,
        token: Option<String>,
    },
    /// The next stretch of history to fetch, if one is due at `now`.
    NextJob {
        now: u64,
    },
    /// A job failed; its room is tried again at `retry_at`.
    JobFailed {
        room_id: String,
        error: String,
        retry_at: u64,
    },
    /// The sealed events of these sessions.
    SealedOf {
        session_ids: Vec<String>,
    },
    /// Sealed events to try again: the oldest tried, `limit` at most.
    SealedToRetry {
        limit: u32,
    },
    /// Says the sealed events were tried once more and still cannot be
    /// read.
    SealedTried {
        event_ids: Vec<String>,
    },
    Search(SearchParams),
    Count(SearchFilter),
    Suggest(SuggestParams),
    Emoji(EmojiParams),
    Message(MessageParams),
    /// Removes everything in the index, for the end of the account.
    Destroy,
    /// Writes out what is pending and closes the index, for the end of the
    /// account's run.
    Close,
}

/// The answer to an [`Op`], of the kind the op asks for.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Reply {
    Done,
    State(IndexState),
    Rooms(Vec<String>),
    Job(Option<Job>),
    Sealed(Vec<Sealed>),
    Page(SearchPage),
    Count(u64),
    Strings(Vec<String>),
    Emoji(Vec<EmojiAlias>),
    Hit(Option<SearchHit>),
}
