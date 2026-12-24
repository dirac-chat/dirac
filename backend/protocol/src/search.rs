//! Message search on this device: an index of the rooms the homeserver
//! cannot search, because it cannot read them.
//!
//! The backend keeps the index itself. Every encrypted room's new messages
//! go in as they arrive, decrypted; a room the user picks also has its
//! history fetched from the homeserver and put in, and is kept complete
//! from then on. The index lives with the account's other stores and goes
//! with them.

use serde::{Deserialize, Serialize};
#[cfg(feature = "ts")]
use ts_rs::TS;

use crate::{Json, common::UserRef};

/// What a search looks for. Every condition given must hold.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct SearchFilter {
    /// The rooms to search. None means no results.
    pub rooms: Vec<String>,
    /// The words to find, as the user typed them. Every word must be in the
    /// message, as a whole word, in any case and with or without accents;
    /// in a script written without spaces (Chinese, Japanese, Thai...) as a
    /// run of characters anywhere in the text. Empty: any message that
    /// meets the other conditions.
    #[serde(default)]
    pub terms: String,
    /// Sent by one of these users.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "ts", ts(optional, as = "Option<Vec<String>>"))]
    pub senders: Vec<String>,
    /// Omit messages from these users before applying the limit or counting.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "ts", ts(optional, as = "Option<Vec<String>>"))]
    pub excluded_senders: Vec<String>,
    /// Mentions this account.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[cfg_attr(feature = "ts", ts(optional, as = "Option<bool>"))]
    pub mentions_me: bool,
    /// Mentions the whole room (`@room`).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[cfg_attr(feature = "ts", ts(optional, as = "Option<bool>"))]
    pub mentions_room: bool,
    /// Mentions one of these users, by its `m.mentions`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "ts", ts(optional, as = "Option<Vec<String>>"))]
    pub mentioned: Vec<String>,
    /// Links to one of these domains (host names, lowercase).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "ts", ts(optional, as = "Option<Vec<String>>"))]
    pub domains: Vec<String>,
    /// Is or has one of these.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "ts", ts(optional, as = "Option<Vec<HasKind>>"))]
    pub has: Vec<HasKind>,
    /// Was reacted to as one of these says; any one of them will do.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "ts", ts(optional, as = "Option<Vec<ReactionPredicate>>"))]
    pub reactions: Vec<ReactionPredicate>,
    /// Sent at or after this time, in milliseconds since the epoch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub after: Option<u64>,
    /// Sent at or before this time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub before: Option<u64>,
}

/// A kind of content a message can have.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum HasKind {
    Image,
    Video,
    Audio,
    File,
    Location,
    Sticker,
    Poll,
    /// A link in its text.
    Url,
}

/// Reactions a message must have: one of `keys` (by anyone, or by
/// `sender`), or any reaction by `sender`.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct ReactionPredicate {
    /// Reaction keys as `ReactionCount::key` gives them.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "ts", ts(optional, as = "Option<Vec<String>>"))]
    pub keys: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub sender: Option<String>,
}

/// The order of the results.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum SearchOrder {
    /// Newest first.
    #[default]
    Newest,
    Oldest,
    /// Best match first (by how often and how rarely the words occur), the
    /// newest first among equals. Without words, newest first.
    Rank,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct SearchParams {
    #[serde(flatten)]
    pub filter: SearchFilter,
    #[serde(default)]
    pub order: SearchOrder,
    /// How many results, 100 at most.
    pub limit: u32,
    /// Where to go on from: the `next` of the page before.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub cursor: Option<String>,
}

/// What a read of the index answered under. The page shows a reply, and
/// keeps showing what it read (results, cards, a menu), only while the
/// index's state (`IndexState::stamp`) has the same session and no newer
/// revision: the revision moves whenever what may be shown narrows (a
/// redaction known and not yet applied, a room left or forgotten, a
/// deletion). A withheld room released again does not move it: what was
/// read before is still true, and the state's `withheld` count says it.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct SearchStamp {
    pub revision: u64,
    /// The account's run on this device.
    pub session: String,
}

/// A page of results.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct SearchPage {
    pub results: Vec<SearchHit>,
    /// The cursor of the next page; absent on the last.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub next: Option<String>,
    #[serde(default)]
    pub stamp: SearchStamp,
}

/// How many indexed messages a search would find.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct SearchTotal {
    pub count: u64,
    pub stamp: SearchStamp,
}

/// Values a search filter can take.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct Suggestions {
    pub items: Vec<String>,
    /// For the kinds that list people: who each of `items` is, in the same
    /// order, by the name and picture stored on this device for the room
    /// they were last active in. Whoever is not known has only an ID.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub people: Option<Vec<UserRef>>,
    /// Only what was read in the time asked for (`patience_ms`): more is
    /// being read, and there once this is asked again. The UI adds this to
    /// what it shows and takes nothing away for it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[cfg_attr(feature = "ts", ts(optional, as = "Option<bool>"))]
    pub partial: bool,
    pub stamp: SearchStamp,
}

/// Custom emoji reacted with, by shortcode.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct EmojiAliases {
    pub items: Vec<EmojiAlias>,
    pub stamp: SearchStamp,
}

/// One indexed message, absent when it is not in the index or not to be
/// shown.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct MessageHit {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub hit: Option<SearchHit>,
    pub stamp: SearchStamp,
}

/// A message found.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    /// The message as an event: `event_id`, `room_id`, `sender`,
    /// `origin_server_ts`, `type` and `content`. The content is the
    /// message's latest edit where it was edited, with the original's
    /// relations (reply, thread).
    pub event: Json,
    /// The ID of the latest edit, where it was edited.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub edited_by: Option<String>,
    /// The reactions to it most given, three at most, and every one the
    /// search asked for.
    pub reactions: Vec<ReactionCount>,
    /// Present on a diagnostic read of one result.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub debug: Option<SearchMatchDebug>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct SearchMatchDebug {
    pub row_id: i64,
    pub search_text: String,
    /// The normalized text supplied to the contentless FTS index.
    pub fts_search_text: String,
    pub fts_query: Option<String>,
    /// Whether this row matches the supplied filters in the index now.
    pub matched: bool,
}

/// How often a message was reacted to with one key.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct ReactionCount {
    /// The reaction as sent: an emoji (in Unicode's composed form) or the
    /// `mxc://` address of a custom one.
    pub key: String,
    /// A custom emoji's shortcode, as its senders most often named it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub shortcode: Option<String>,
    pub count: u32,
    /// When it was last given.
    pub latest: u64,
}

/// What a suggestion lists. People come from the index and, for the rooms
/// it does not keep, from their latest messages stored on this device.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum SuggestKind {
    /// Senders of messages, the most recent first.
    Senders,
    /// Users mentioned in messages, the most recent first.
    Mentioned,
    /// Senders of reactions, the most recent first.
    ReactionSenders,
    /// Domains of links, the most linked first.
    Domains,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct SuggestParams {
    pub kind: SuggestKind,
    pub rooms: Vec<String>,
    /// Part of what to suggest, in any case; of people, part of their name
    /// or ID, those where one begins with it first.
    #[serde(default)]
    pub query: String,
    /// 200 at most.
    pub limit: u32,
    /// For the kinds that list people: how long the answer may wait for what
    /// is not in memory yet, in milliseconds. What is known by then is the
    /// answer (`Suggestions::partial`). Without it the answer is complete.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub patience_ms: Option<u32>,
    /// Asked before anyone sees the answer: nothing more is read behind it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[cfg_attr(feature = "ts", ts(optional, as = "Option<bool>"))]
    pub ahead: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct EmojiParams {
    /// The rooms searched: only what was reacted there counts.
    pub rooms: Vec<String>,
    /// Part of a shortcode, in any case.
    pub query: String,
    /// 100 at most.
    pub limit: u32,
}

/// A custom emoji reacted with, by a shortcode it was given.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct EmojiAlias {
    /// Its `mxc://` address, which is also its reaction key.
    pub key: String,
    pub shortcode: String,
    pub uses: u32,
    pub latest: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct MessageParams {
    pub room_id: String,
    pub event_id: String,
    /// The filters to check against this row for Developer Tools.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub debug_filter: Option<SearchFilter>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct PickRoomParams {
    pub room_id: String,
    /// Whether the room's history is to be searchable too: fetched, and
    /// kept complete. Taking it back stops fetching and keeps what is in.
    pub picked: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct ForgetRoomParams {
    pub room_id: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct ResetIndexParams {
    /// Whether the rooms picked keep their pick, so that their history is
    /// fetched again.
    pub keep_picks: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct SetIndexingParams {
    /// Off stops all indexing on this device and keeps what is indexed.
    pub enabled: bool,
    /// Only when no choice was made for this account yet: the app's stored
    /// choice, which the UI hands to every account. An account indexes
    /// nothing until a choice is made.
    #[serde(default)]
    pub only_if_unset: bool,
}

/// The state of the index, for the `searchIndex` stream.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct IndexState {
    /// Whether messages are being indexed on this device.
    pub enabled: bool,
    /// Whether a choice to index or not was made for this account; until
    /// it is, nothing is indexed (`search.setIndexing` with `onlyIfUnset`).
    #[serde(default)]
    pub settled: bool,
    /// Why the index cannot be used here, when it cannot.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub unavailable: Option<IndexUnavailable>,
    /// Whether a list of rooms has been read. It can still be shown while
    /// the index is temporarily unavailable.
    #[serde(default)]
    pub rooms_known: bool,
    /// The index status of joined rooms with indexed messages or picked,
    /// by room ID. Withholding search results does not remove a room's
    /// status from this list.
    pub rooms: Vec<IndexedRoom>,
    /// The revision and session reads are shown under (`SearchStamp`).
    #[serde(default)]
    pub stamp: SearchStamp,
    /// Rooms withheld from every read until the index applied redactions
    /// of theirs.
    #[serde(default)]
    pub withheld: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum IndexUnavailable {
    /// The index is still being opened.
    Opening,
    /// This device cannot store it: in a browser, the origin's private file
    /// system cannot be used (a private window, or no tab that can hold
    /// it).
    NoStorage,
    /// It could not be started here: its worker or thread did not start,
    /// or opening it failed for a reason that says nothing about what is
    /// stored. The index is kept as it is, and the next start of the app,
    /// or the web host's own next try, opens it.
    Failed,
    /// What is stored cannot be read: its file is not a database, or not
    /// one this login's key opens, or it is damaged, and a second try said
    /// the same. It is kept until the user deletes it (`search.reset`).
    Unreadable,
    /// It was written by a newer version of the app, which this one cannot
    /// read: it is kept until the user deletes it (`search.reset`).
    Newer,
    /// It works, but is behind on its requests: too many wait, or one has
    /// run longer than a request is waited for. It answers again once it
    /// caught up, and the state says so by itself.
    Busy,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct IndexedRoom {
    pub room_id: String,
    /// How many messages of the room are indexed.
    pub messages: u64,
    /// Whether its history is wanted (see `search.pickRoom`).
    pub picked: bool,
    pub history: HistoryState,
    /// When the oldest indexed message was sent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub oldest: Option<u64>,
    /// When the newest indexed message was sent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub newest: Option<u64>,
    /// Messages seen that this device cannot read yet; they go in when
    /// their keys arrive.
    pub waiting_for_keys: u64,
    /// What went wrong last while fetching, while it is retried.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub error: Option<String>,
    /// Messages this device let go unread: they waited too long for their
    /// keys. They come back only if the room's index is deleted and its
    /// history fetched again.
    #[serde(default)]
    pub missing: u64,
    #[serde(default)]
    pub progress: IndexProgress,
}

/// The room's current history position and retry state.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct IndexProgress {
    pub head_event: Option<String>,
    pub head_ts: Option<u64>,
    pub back_token: Option<String>,
    pub failures: u64,
    pub retry_at: Option<u64>,
    pub pending_gaps: u64,
    pub next_gap: Option<IndexGap>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct IndexGap {
    pub id: i64,
    pub token: Option<String>,
    pub stop_event: String,
    pub stop_ts: u64,
}

/// How far a room's history is indexed.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum HistoryState {
    /// Not wanted: only what arrived on this device goes in.
    NotPicked,
    /// Being fetched, or waiting its turn.
    Fetching,
    /// Fetching failed; it is tried again later.
    Retrying,
    /// Everything back to the room's beginning (as far as the account can
    /// see) is in, and what arrives is added.
    Complete,
    /// Fetched like `Complete`, but some messages are not in (`missing`).
    Incomplete,
}
