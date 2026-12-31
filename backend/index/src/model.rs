//! What goes into the index and what the index is asked: plain data, so
//! that the store can run in the backend's own process or in a worker of
//! its own (the web) with the same calls.

use dirac_protocol::{
    Json,
    search::{
        EmojiAlias, EmojiParams, IndexState, MessageParams, SearchFilter, SearchHit, SearchPage,
        SearchParams, SuggestKind,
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
    /// Whether the event came encrypted; `None` where that is not known.
    #[serde(default)]
    pub came_encrypted: Option<bool>,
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
    /// Whether the edit came encrypted; `None` where that is not known. One
    /// known not to have is none of a message known to have.
    #[serde(default)]
    pub came_encrypted: Option<bool>,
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

/// A sealed event, by its room and ID: an ID alone may name an event of
/// another room.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SealedRef {
    pub room_id: String,
    pub event_id: String,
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
    /// turned out to be nothing the index takes. Only that room's goes.
    Unsealed {
        room_id: String,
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
        /// Where this page started (the job's token): the walk goes on
        /// from here again should the homeserver refuse `token`
        /// (`Op::JobFailed`).
        #[serde(default)]
        from: Option<String>,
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

/// The newest event the index knows of a room, from where a stretch a
/// sync skips is filled back to.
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
        /// When it was sent, for what the state shows.
        stop_ts: u64,
        #[serde(default)]
        epoch: u64,
        /// The room is not picked: the stretch is read only back to when
        /// this device was made, and only what came since goes in, as live.
        #[serde(default)]
        live_only: bool,
    },
}

impl Job {
    /// A read of a room not picked with no event to stop at: back to when
    /// this device was made, which can take many pages. Such jobs come last
    /// and are paced (see `next_job`).
    pub fn is_long(&self) -> bool {
        matches!(
            self,
            Job::Gap {
                live_only: true,
                stop_event,
                ..
            } if stop_event.is_empty()
        )
    }
}

/// The choice to index a write was read under (`Op::Apply::choice`): the
/// number `Op::Choice` answered, or `None` before the backend knew it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Choice {
    Known(u64),
    Unknown,
}

/// A request to the index.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Op {
    /// Binds the index to the account it is made for (its user ID and
    /// device) and answers whether it is that account's: `Reply::Owned`.
    /// An index made for nobody yet and holding nothing becomes `owner`'s;
    /// one made for another account, or holding what nobody claimed, is
    /// not, and the caller deletes it without reading it. Asked before any
    /// other request whenever the index is opened.
    Claim {
        owner: String,
    },
    /// Rebinds an existing index after the account registry authorizes a
    /// replacement device. Only the exact previous owner can transfer it
    /// and the Matrix user ID must match. When startup could not read the
    /// retired device, the registry-proven index may use the previous
    /// user's ID followed by a space. Answers `Reply::Owned`.
    Rebind {
        previous: String,
        owner: String,
    },
    /// Whether indexing is on, and the state of the rooms.
    State,
    SetEnabled(bool),
    /// Sets whether indexing is on unless a choice was made already: for
    /// the app's stored choice, which a new index takes before it indexes
    /// anything.
    SetDefault(bool),
    /// Applies the redactions among `changes`, whatever else holds: a cut,
    /// a reset, a job called off, indexing off. The rest is ignored.
    Remove {
        changes: Vec<Change>,
    },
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
        /// The cut (`Op::Cuts`) the changes were read under: what a room
        /// says from before it was forgotten or deleted, or the index reset,
        /// since then is dropped, and so are its heads, its progress and its
        /// word that the account is in it.
        seen: u64,
        /// For what the sync brought: the account's choice to index
        /// (`Op::Choice`) when it came, `None` where it was not known yet.
        /// Its text is written only under the choice it came under, and
        /// with indexing on: what came while indexing was off never goes
        /// in, whenever indexing is turned on again. A page of history or
        /// a sealed event read again leaves it out: its job's epoch and its
        /// cut stand for it.
        #[serde(default)]
        choice: Option<Choice>,
    },
    /// The account's choice to index, as a number that moves whenever the
    /// choice is made or changed: `Reply::Count`.
    Choice,
    /// The rooms the account forgot whose forget the homeserver has not
    /// confirmed yet (`Leave` with `forget`): `Reply::Rooms`.
    Forgotten,
    /// The homeserver confirmed the forget of `room_id`, or it no longer
    /// waits: it stays closed, and is no longer tried again.
    ForgetSent {
        room_id: String,
    },
    /// The account joined `room_id` again itself (its own join, or a pick
    /// of a room it is in): a room left or forgotten takes text again,
    /// under a new cut, so that nothing read before goes in. A sync that
    /// says the account is in a room (`Apply::joined`) reopens only one it
    /// left, never one it forgot. Answers the latest cut.
    Reopen {
        room_id: String,
    },
    /// Redactions of the room were too many to keep one by one: what the
    /// index has of it goes, except its pick and what it knows redacted,
    /// and a picked room's history is fetched again from its newest event.
    /// Applied once for each `(source, seq)`: the same one again, or an
    /// older one of the same source, changes nothing. Answers the room's
    /// new cut.
    Invalidate {
        room_id: String,
        /// The store the invalidation comes from, and its place there.
        source: String,
        seq: u64,
    },
    /// A record of what was redacted could not be read, and the rooms it
    /// named are not known, or redactions came in too many rooms to keep:
    /// every room's text goes, the picks, the choice to index and what the
    /// index knows redacted stay, and picked rooms' history is fetched again.
    /// Applied once for each `(source, seq)`, like [`Op::Invalidate`].
    /// Answers the new cut.
    Repair {
        /// The store the repair comes from, and its place there.
        source: String,
        seq: u64,
    },
    /// The latest cut: `Reply::Count`. Every forget, deletion of a room and
    /// reset is one, and answers with its number. A room left is not: what
    /// a later sync says of it, that the account is in it again, counts.
    Cuts,
    /// The rooms left, which take only removals until a sync has the
    /// account in them again (`Apply::joined`).
    Closed,
    /// Which of `event_ids` of `room_id` the index knows redacted:
    /// `Reply::Strings`.
    Redacted {
        room_id: String,
        event_ids: Vec<String>,
    },
    /// Whether the index applied an invalidation of `room_id`, or of
    /// everything, since it was made: `Reply::Count`, 0 when not. What was
    /// redacted there may not be known one by one.
    Invalidated {
        room_id: String,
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
    /// deletes it, and records the forget as not confirmed yet
    /// (`Forgotten`), in one transaction; the deleted text is written out
    /// of the files before it answers.
    Leave {
        room_id: String,
        forget: bool,
    },
    Reset {
        keep_picks: bool,
    },
    /// Records that a sync skipped part of a room: what lies between its
    /// head and `token` (or the room's newest event) is fetched; for a room
    /// not picked only what came since this device was made (`Job::Gap`).
    /// Nothing is skipped when `brought`, the events the sync did bring,
    /// holds the head: as when a new sync session sends every room again.
    AddGap {
        room_id: String,
        token: Option<String>,
        #[serde(default)]
        brought: Vec<String>,
    },
    /// The next stretch of history to fetch, if one is due at `now`.
    NextJob {
        now: u64,
    },
    /// A job failed and is tried again at `retry_at`; `Reply::Count`, 1
    /// where this report started the job again, else 0. The same report
    /// twice counts once. With `refused`, the homeserver refused the page itself
    /// (its token, most likely): after [`REFUSALS_BEFORE_RESTART`] such
    /// reports in a row, the job starts again from the room's newest event
    /// at once, the stretch to fill (`gap`) or the walk back, keeping what
    /// the index has: what is fetched again is there already, and goes in
    /// once.
    JobFailed {
        room_id: String,
        error: String,
        retry_at: u64,
        #[serde(default)]
        refused: bool,
        /// The stretch the failed job was filling; `None` for the walk
        /// back.
        #[serde(default)]
        gap: Option<i64>,
    },
    /// The time of the oldest event the index keeps anything of in
    /// `room_id`, a message, an edit, a reaction or one waiting for its
    /// key: `Reply::Oldest`.
    Oldest {
        room_id: String,
    },
    /// The sealed events of these sessions, a page at a time: `limit` at
    /// most, after the event ID `after`.
    SealedOf {
        session_ids: Vec<String>,
        #[serde(default)]
        after: Option<String>,
        #[serde(default)]
        limit: u32,
    },
    /// Sealed events to try again: the oldest tried, `limit` at most. Those
    /// that waited too long, or too many, are let go first.
    SealedToRetry {
        limit: u32,
    },
    /// Says the sealed events were tried once more, at `at`, and still
    /// cannot be read. The same report twice counts once.
    SealedTried {
        events: Vec<SealedRef>,
        #[serde(default)]
        at: u64,
    },
    Search(SearchParams),
    Count(SearchFilter),
    /// The domains linked in `rooms` that contain `query`, the most linked
    /// first: `Reply::Strings`.
    Domains {
        rooms: Vec<String>,
        query: String,
        limit: u32,
    },
    /// Who was active in `rooms` as `kind` says, each once, where and when
    /// they were last, the most recent first: `Reply::People`.
    People {
        kind: SuggestKind,
        rooms: Vec<String>,
        #[serde(default)]
        limit: Option<u32>,
    },
    /// Custom emoji reacted with in `rooms`, the rooms the account is in.
    Emoji {
        params: EmojiParams,
        rooms: Vec<String>,
    },
    Message(MessageParams),
    /// Removes everything in the index, for the end of the account.
    Destroy,
    /// Writes out what is pending and closes the index, for the end of the
    /// account's run.
    Close,
}

/// Where and when someone was last active.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LastActive {
    pub user_id: String,
    pub room_id: String,
    pub ts: u64,
}

/// The answer to an [`Op`], of the kind the op asks for.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Reply {
    Done,
    Owned(bool),
    State(IndexState),
    Rooms(Vec<String>),
    Job(Option<Job>),
    Sealed(Vec<Sealed>),
    Page(SearchPage),
    Count(u64),
    Strings(Vec<String>),
    People(Vec<LastActive>),
    Emoji(Vec<EmojiAlias>),
    Hit(Option<SearchHit>),
    /// A time, `None` where there is none.
    Oldest(Option<u64>),
}

/// How many refusals of a job's page in a row start the job again from the
/// room's newest event (`Op::JobFailed`).
pub const REFUSALS_BEFORE_RESTART: u64 = 5;
