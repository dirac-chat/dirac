//! The command and stream tables: the one place that says which commands and
//! streams exist, what they take and what they return.

use serde::{Serialize, de::DeserializeOwned};
use serde_json::Value;
#[cfg(feature = "ts")]
use ts_rs::{TS, TypeVisitor};

#[cfg(feature = "ts")]
use crate::typescript::Collector;
use crate::{
    accounts::*, auth::*, calls::*, common::*, crypto::*, devices::*, media::*, notifications::*,
    prefetch::*, presence::*, profile::*, push::*, qr::*, rooms::*, search::*, session::Session,
    settings::*, storage::*, timeline::*, verification::*,
};

/// Whether a command or stream belongs to one account or to the app.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Scope {
    /// No account: the registry and app settings.
    App,
    /// Requires the envelope's `account`.
    Account,
}

/// How a stream's state changes after its snapshot.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Shape {
    /// One value, replaced as a whole by a new snapshot.
    Value,
    /// Values keyed by one of their fields; the snapshot is an array of
    /// them, diffs are [`KeyedOp`]s.
    Keyed { key: &'static str },
    /// An ordered list; the snapshot is an array, diffs are [`ListOp`]s.
    List,
}

#[cfg(feature = "ts")]
pub trait Command {
    const NAME: &'static str;
    const SCOPE: Scope;
    type Params: Serialize + DeserializeOwned + TS;
    type Result: Serialize + DeserializeOwned + TS;
}

#[cfg(not(feature = "ts"))]
pub trait Command {
    const NAME: &'static str;
    const SCOPE: Scope;
    type Params: Serialize + DeserializeOwned;
    type Result: Serialize + DeserializeOwned;
}

#[cfg(feature = "ts")]
pub trait StreamDef {
    const NAME: &'static str;
    const SCOPE: Scope;
    const SHAPE: Shape;
    type Params: Serialize + DeserializeOwned + TS;
    /// The value for [`Shape::Value`], the element otherwise.
    type Item: Serialize + DeserializeOwned + TS;
}

#[cfg(not(feature = "ts"))]
pub trait StreamDef {
    const NAME: &'static str;
    const SCOPE: Scope;
    const SHAPE: Shape;
    type Params: Serialize + DeserializeOwned;
    /// The value for [`Shape::Value`], the element otherwise.
    type Item: Serialize + DeserializeOwned;
}

/// A command or stream named in a message does not exist, or its parameters
/// do not parse.
#[derive(Debug)]
pub enum ParseError {
    Unknown(String),
    Params {
        name: String,
        error: serde_json::Error,
    },
}

impl From<ParseError> for BackendError {
    fn from(e: ParseError) -> Self {
        match e {
            ParseError::Unknown(name) => BackendError::bad_request(format!("unknown: {name}")),
            ParseError::Params { name, error } => {
                BackendError::bad_request(format!("bad parameters for {name}: {error}"))
            }
        }
    }
}

/// Parameters may be omitted when every field is optional.
fn parse_params<T: DeserializeOwned>(name: &str, params: Value) -> Result<T, ParseError> {
    let params = if params.is_null() {
        Value::Object(Default::default())
    } else {
        params
    };
    serde_json::from_value(params).map_err(|error| ParseError::Params {
        name: name.to_owned(),
        error,
    })
}

#[cfg(feature = "ts")]
pub struct CommandMeta {
    pub name: &'static str,
    pub scope: Scope,
    pub params_ts: fn(&ts_rs::Config) -> String,
    pub result_ts: fn(&ts_rs::Config) -> String,
    pub collect: fn(&mut Collector),
}

#[cfg(feature = "ts")]
pub struct StreamMeta {
    pub name: &'static str,
    pub scope: Scope,
    pub shape: Shape,
    pub params_ts: fn(&ts_rs::Config) -> String,
    pub item_ts: fn(&ts_rs::Config) -> String,
    pub collect: fn(&mut Collector),
}

macro_rules! commands {
    ($( $(#[$doc:meta])* $name:literal => $ty:ident($params:ty) -> $result:ty, $scope:ident; )*) => {
        $(
            $(#[$doc])*
            pub struct $ty;

            impl Command for $ty {
                const NAME: &'static str = $name;
                const SCOPE: Scope = Scope::$scope;
                type Params = $params;
                type Result = $result;
            }
        )*

        /// A command with its parameters parsed.
        #[derive(Debug)]
        pub enum Request {
            $( $ty($params), )*
        }

        impl Request {
            pub fn parse(method: &str, params: Value) -> Result<Self, ParseError> {
                match method {
                    $( $name => Ok(Request::$ty(parse_params(method, params)?)), )*
                    _ => Err(ParseError::Unknown(method.to_owned())),
                }
            }

            pub fn name(&self) -> &'static str {
                match self { $( Request::$ty(_) => $name, )* }
            }

            pub fn scope(&self) -> Scope {
                match self { $( Request::$ty(_) => Scope::$scope, )* }
            }
        }

        #[cfg(feature = "ts")]
        pub fn command_table() -> Vec<CommandMeta> {
            vec![ $( CommandMeta {
                name: $name,
                scope: Scope::$scope,
                params_ts: <$params as TS>::name,
                result_ts: <$result as TS>::name,
                collect: |c| {
                    c.visit::<$params>();
                    c.visit::<$result>();
                },
            }, )* ]
        }
    };
}

macro_rules! streams {
    ($( $(#[$doc:meta])* $name:literal => $ty:ident($params:ty) -> $shape:expr, $item:ty, $scope:ident; )*) => {
        $(
            $(#[$doc])*
            pub struct $ty;

            impl StreamDef for $ty {
                const NAME: &'static str = $name;
                const SCOPE: Scope = Scope::$scope;
                const SHAPE: Shape = $shape;
                type Params = $params;
                type Item = $item;
            }
        )*

        /// A subscription with its parameters parsed.
        #[derive(Debug)]
        pub enum Subscribe {
            $( $ty($params), )*
        }

        impl Subscribe {
            /// Every stream there is.
            pub const NAMES: &'static [&'static str] = &[ $( $name ),* ];

            pub fn parse(stream: &str, params: Value) -> Result<Self, ParseError> {
                match stream {
                    $( $name => Ok(Subscribe::$ty(parse_params(stream, params)?)), )*
                    _ => Err(ParseError::Unknown(stream.to_owned())),
                }
            }

            pub fn name(&self) -> &'static str {
                match self { $( Subscribe::$ty(_) => $name, )* }
            }

            pub fn scope(&self) -> Scope {
                match self { $( Subscribe::$ty(_) => Scope::$scope, )* }
            }
        }

        #[cfg(feature = "ts")]
        pub fn stream_table() -> Vec<StreamMeta> {
            vec![ $( StreamMeta {
                name: $name,
                scope: Scope::$scope,
                shape: $shape,
                params_ts: <$params as TS>::name,
                item_ts: <$item as TS>::name,
                collect: |c| {
                    c.visit::<$params>();
                    c.visit::<$item>();
                },
            }, )* ]
        }
    };
}

commands! {
    /// The handshake: the first command a UI sends.
    "app.hello" => AppHello(HelloParams) -> Hello, App;
    "app.state" => AppGetState(Empty) -> AppState, App;
    /// Forgets the sessions left that `app.state` named: the user was told.
    "app.dismissSessionsLeft" => AppDismissSessionsLeft(DismissSessionsLeft) -> (), App;
    /// Forgets the retired sign-ins in `done`, whose page data the page
    /// deleted (`AppState::retired`).
    "app.dismissRetired" => AppDismissRetired(DismissRetired) -> (), App;

    /// Creates a pending account for the `auth.*` commands to log in.
    "accounts.beginLogin" => AccountsBeginLogin(BeginLoginParams) -> BeginLogin, App;
    "accounts.confirmRecovery" => AccountsConfirmRecovery(ConfirmRecoveryParams) -> String, App;
    /// Logs the account out if it can, and deletes its stores. Fails, with
    /// the account kept and marked `teardownUnfinished`, when something
    /// stored could not be deleted; removing it again finishes the job.
    "accounts.remove" => AccountsRemove(RemoveParams) -> Removed, App;
    "accounts.reorder" => AccountsReorder(ReorderParams) -> (), App;
    "accounts.setLabel" => AccountsSetLabel(SetLabelParams) -> (), App;
    /// Records the account that is open, so the app reopens to it.
    "accounts.setActive" => AccountsSetActive(AccountParams) -> (), App;
    /// Hands the backend this device's push token, or says it has none:
    /// every account sets its pusher with it, or deletes it, at once and at
    /// every start. Fails `unsupported` where pushes do not reach the
    /// backend (the web).
    "push.setToken" => PushSetToken(SetPushTokenParams) -> (), App;
    /// The media pre-fetch's settings, usage and pause, on hosts with
    /// `mediaPrefetch`; elsewhere it fails `unsupported`.
    "prefetch.state" => PrefetchGetState(Empty) -> PrefetchState, App;
    /// Replaces the pre-fetch settings; smaller storage is cleaned at once.
    "prefetch.setSettings" => PrefetchSetSettings(PrefetchSettings) -> (), App;
    /// Deletes everything pre-fetched, for every account.
    "prefetch.clear" => PrefetchClear(Empty) -> (), App;
    /// How much room the accounts' stores take on this device, as far as
    /// the host can tell without reading through them.
    "storage.use" => StorageGetUse(Empty) -> StorageUse, App;

    /// Resolves what the user typed to a homeserver and what it offers.
    "auth.discover" => AuthDiscover(DiscoverParams) -> ServerInfo, Account;
    "auth.loginPassword" => AuthLoginPassword(LoginPasswordParams) -> LoggedIn, Account;
    "auth.ssoUrl" => AuthSsoUrl(SsoUrlParams) -> SsoUrl, Account;
    "auth.loginToken" => AuthLoginToken(LoginTokenParams) -> LoggedIn, Account;
    /// Single sign-on in the system's browser, which returns to the backend
    /// on a loopback address (hosts with `ssoLoopback`). Finishes with the
    /// login, or fails after five minutes; a second call gives up the first.
    "auth.loginSso" => AuthLoginSso(LoginSsoParams) -> LoggedIn, Account;
    /// Signs this device in with a QR code that a signed-in device scans, or
    /// shows (`scanned`). The `auth.qr` stream says what the user has to do;
    /// the command finishes with the login, the device verified and holding
    /// the account's keys, or fails with no session left. Another call gives
    /// up the first.
    "auth.loginQr" => AuthLoginQr(LoginQrParams) -> LoggedIn, Account;
    /// The digits the other device shows, in the phase `enterCheckCode`.
    "auth.qrCheckCode" => AuthQrCheckCode(QrCheckCodeParams) -> (), Account;
    /// Gives up `auth.loginQr`, and tells the other device. One that has not
    /// begun yet then does not.
    "auth.qrCancel" => AuthQrCancel(QrCancelParams) -> (), Account;
    /// Whether the homeserver takes new accounts, and what it asks of them.
    "auth.registerFlows" => AuthRegisterFlows(RegisterFlowsParams) -> RegisterFlows, Account;
    /// Creates an account and logs in to it, like `auth.loginPassword`.
    /// Asks (`uia`) for every stage the homeserver wants: a registration
    /// token, accepting its terms, a CAPTCHA, the link of an email
    /// (answer `sendTo` first to have it sent). Fails `cancelled` when the
    /// user gives up. A homeserver that makes the account without logging
    /// in to it leaves the slot a blank login (`signedIn` false): the user
    /// logs in next.
    "auth.register" => AuthRegister(RegisterParams) -> Registered, Account;
    /// Sets a new password for the account behind an email address, without
    /// logging in. The homeserver mails a link first; the command then asks
    /// (`uia`, with `emailSentTo`) until the user has followed it, and for
    /// the password (the password stage names the address) if the
    /// homeserver wants it. Other devices stay signed in.
    "auth.resetPassword" => AuthResetPassword(ResetPasswordParams) -> (), Account;
    /// Ends the session on the homeserver and deletes what this device
    /// stored for it: the slot is a blank login again. One that stopped part
    /// way (`teardownUnfinished`) is finished by the next logout.
    "auth.logout" => AuthLogout(Empty) -> Removed, Account;

    "timeline.paginate" => TimelinePaginate(PaginateParams) -> Paginated, Account;
    /// Loads part of the messages missing before an item marked `gapBefore`
    /// or after one marked `gapAfter`,
    /// in place: they join the timeline between the rows around the gap,
    /// and the mark moves to the first of them while some are still missing.
    "timeline.fillGap" => TimelineFillGap(FillGapParams) -> GapFilled, Account;
    /// Lists more of a room's threads in its `threads` stream, which has to
    /// run: those active last before the ones it got from the homeserver so
    /// far. Answered once they are in the stream.
    "threads.more" => ThreadsMore(RoomParams) -> ThreadsListed, Account;
    "timeline.send" => TimelineSend(SendParams) -> Sent, Account;
    /// Queues a raw event and waits for the send queue's outcome for it.
    "timeline.sendConfirmed" => TimelineSendConfirmed(SendConfirmedParams) -> EventIdResult, Account;
    /// Queues an attachment. Its local echo shows the upload's progress;
    /// `timeline.cancel` stops the upload, `timeline.retry` tries a failed
    /// one again. What is still queued when the app closes goes out at the
    /// next start, unless it is more than seven days old.
    "timeline.sendAttachment" => TimelineSendAttachment(SendAttachmentParams) -> Sent, Account;
    /// Sends an edit of a message past the room's send queue and answers
    /// with what the homeserver said: the edit's event ID, or its refusal or
    /// a network failure as the error. On desktop and Android the request
    /// is tried up to three times, with one transaction ID and the client's
    /// request timeout; on the web it is sent once, with no timeout of its
    /// own. Nothing is kept to try again after, and the timeline shows the
    /// edit once it comes back from the homeserver. A message still in the queue is changed there instead. An
    /// edit of a message that is still being sent waits up to 30 s for it,
    /// and one made before this run's first sync waits for it as long. A
    /// deleted message is not edited (`bad_request`).
    "timeline.edit" => TimelineEdit(EditParams) -> Edited, Account;
    /// Cancels the edit named `editId` while it waits and has not been sent:
    /// it fails `cancelled` and nothing is sent. One already on its way is
    /// not taken back. Nothing happens for a name no edit in flight has.
    "timeline.cancelEdit" => TimelineCancelEdit(CancelEditParams) -> (), Account;
    "timeline.redact" => TimelineRedact(RedactParams) -> (), Account;
    /// Adds the reaction, or removes it if the account already sent it.
    "timeline.react" => TimelineReact(ReactParams) -> (), Account;
    /// Takes in what v1.9.3 kept in this browser of the account's emoji
    /// usage, which may hold uses it never wrote to the account's data.
    /// Answers once they are in this device's stores.
    "emoji.importUsage" => EmojiImportUsage(ImportEmojiUsageParams) -> (), Account;
    "timeline.retry" => TimelineRetry(ItemParams) -> (), Account;
    /// Takes back a message that has not gone out. A message that is being
    /// sent goes out anyway, and the answer says so. The item may also be
    /// named by the transaction ID `timeline.send` or
    /// `timeline.sendAttachment` answered, before its local echo shows.
    "timeline.cancel" => TimelineCancel(ItemParams) -> Cancelled, Account;
    /// Marks everything in the timeline as read.
    "timeline.markRead" => TimelineMarkRead(MarkReadParams) -> (), Account;
    /// The full JSON of one event, for view-source.
    "event.raw" => EventRaw(EventParams) -> Json, Account;
    /// Local metadata for Developer Tools when a message cannot be decrypted.
    "event.decryptionInfo" => EventDecryptionInfo(EventParams) -> Json, Account;
    /// One event as a timeline shows it, as it reads after its latest edit
    /// when the homeserver bundles that, without reactions or receipts: for
    /// a list that the timeline it belongs to did not load.
    "event.item" => EventItemGet(EventParams) -> EventItem, Account;

    "room.create" => RoomCreate(CreateRoomParams) -> RoomIdResult, Account;
    "room.join" => RoomJoin(JoinParams) -> RoomIdResult, Account;
    "room.leave" => RoomLeave(RoomParams) -> (), Account;
    /// The room's own pre-fetch choice; `default` where it has none.
    "prefetch.roomChoice" => PrefetchRoomChoice(RoomParams) -> RoomPrefetch, Account;
    /// `never` deletes what was pre-fetched of the room.
    "prefetch.setRoomChoice" => PrefetchSetRoomChoice(SetRoomPrefetchParams) -> (), Account;
    /// Tells the pre-fetch which rooms and senders of this account may ask the
    /// homeserver for link previews.
    "prefetch.setLinkPreviews" => PrefetchSetLinkPreviews(PrefetchLinkPreviews) -> (), Account;
    "room.forget" => RoomForget(RoomParams) -> (), Account;
    /// Invites a user. When the room's history is visible to new members,
    /// its keys are sent to the invitee once the invite is taken (MSC4268).
    "room.invite" => RoomInvite(MemberActionParams) -> InviteResult, Account;
    /// Sends the keys of the room's history to a user again, after an invite
    /// whose `history` was not done: when the homeserver, asked right before
    /// they leave, says that this account is in the room and the user is
    /// invited to it or in it. Any member may.
    "room.shareHistory" => RoomShareHistory(MemberParams) -> HistoryShare, Account;
    "room.kick" => RoomKick(MemberActionParams) -> (), Account;
    "room.ban" => RoomBan(MemberActionParams) -> (), Account;
    "room.unban" => RoomUnban(MemberActionParams) -> (), Account;
    "room.setState" => RoomSetState(SetStateParams) -> EventIdResult, Account;
    /// Pins a message, or unpins it, in the room's list as it is when the
    /// homeserver takes it. Answers once it has; over a close too, it is
    /// tried until the homeserver takes it or refuses it for good.
    "room.setPinned" => RoomSetPinned(SetPinnedParams) -> (), Account;
    /// State events as the backend has them stored, raw.
    "room.getState" => RoomGetState(GetStateParams) -> Vec<Json>, Account;
    "room.getStates" => RoomGetStates(GetStatesParams) -> Vec<RoomStates>, Account;
    "room.setTyping" => RoomSetTyping(TypingParams) -> (), Account;
    /// "Drop Typing Status": the room's `typing` and `typingRooms` stop
    /// showing everyone shown typing there now, until the homeserver stops
    /// naming them and names them anew.
    "room.dropTyping" => RoomDropTyping(RoomParams) -> (), Account;
    /// Gets an encrypted room ready for the message the user is writing, as
    /// sending one does first: the members' devices learned and given the
    /// room's key. In a room with many devices that takes seconds, so the UI
    /// asks as soon as the user starts writing there; the message's send
    /// checks all of it again when it runs. Does nothing in a room not known
    /// to be encrypted, and shares nothing when every device has the key.
    /// `false` when it was too soon to do anything (before the first sync,
    /// or while a preparation of the room ran): asking later may do more.
    "room.prepareToEncrypt" => RoomPrepareToEncrypt(RoomParams) -> bool, Account;
    /// Loads who left the room or was kicked, where the member list may lack
    /// some of them: it is asked for without them once this device had them
    /// all, since they can be many times the members. The `members` stream
    /// brings them; until then it shows those it knows.
    "room.loadDeparted" => RoomLoadDeparted(RoomParams) -> (), Account;
    /// The servers a link to the room should name, so that someone who is
    /// not in the room yet can reach it.
    "room.via" => RoomVia(RoomParams) -> Vec<String>, Account;
    /// The first event of a room sent at or after a time, as the homeserver
    /// finds it. Fails `matrix` with `M_NOT_FOUND` when there is none.
    "room.eventAt" => RoomEventAt(EventAtParams) -> EventIdResult, Account;
    /// Marks a room as read up to its latest event, without opening it.
    "room.markRead" => RoomMarkRead(MarkRoomReadParams) -> (), Account;
    "rooms.markRead" => RoomsMarkRead(MarkRoomsReadParams) -> Vec<String>, Account;
    /// A page of the events the homeserver notified about, newest first, in
    /// rooms the account is in. The homeserver keeps this record by its push
    /// rules alone; encrypted events are decrypted here. Fails `unsupported`
    /// where the homeserver keeps no such record.
    "notifications.list" => NotificationsList(ListNotificationsParams) -> NotificationsPage, Account;
    /// Which of these messages of the homeserver's record may still be
    /// unread, in the same order, as the rooms' counts have them now: a
    /// message is read only once something held here reads or removes it
    /// (a receipt, an own message, a redaction); one the device cannot
    /// place yet, or that its room's count has not caught up with, stays
    /// unread as the record said. A message of a room left is unread or
    /// read as the record said.
    "notifications.stillUnread" => NotificationsStillUnread(StillUnreadParams) -> Vec<bool>, Account;
    /// Whether a pending alert's room is still joined and the event has
    /// not been read or redacted since sync announced it.
    "notifications.canDeliver" => NotificationsCanDeliver(CanDeliverParams) -> Option<Deliverable>, Account;
    /// The room a window has in front of the user. The window says it when
    /// it changes and every half minute while it holds (it counts for little
    /// longer), and takes it back when it ends. The account's other devices
    /// hear of it and stay silent for what comes there, read or not.
    "notifications.inFront" => NotificationsInFront(InFrontParams) -> (), Account;
    /// The messages this device's rules count as unread notifications, in
    /// rooms the account is in and has not muted, among the events held
    /// here: what the room list counts, one message at a time, as each
    /// reads now. Unordered.
    "notifications.local" => NotificationsLocal(Empty) -> Vec<ListedNotification>, Account;
    /// Hands the backend this device's rules for unread counts. The `rooms`
    /// and `accounts` streams follow them from then on, and the backend keeps
    /// them for its next start.
    "notifications.setRules" => NotificationsSetRules(UnreadRules) -> (), Account;
    /// Mutes a room for the account with the standard push rule, the one
    /// other clients write and read: an `override` rule named after the room
    /// that matches it and does nothing. Unmuting deletes that rule, and
    /// leaves a rule of the same name that is not a mute alone.
    "notifications.muteRoom" => NotificationsMuteRoom(MuteRoomParams) -> (), Account;
    /// Blocks or allows mentions from one user for the account, stored in the
    /// account's own data (`chat.dirac.blocked_mentions.v1.<hash>`), never in
    /// push rules or local settings.
    "notifications.setBlockedMention" => NotificationsSetBlockedMention(SetBlockedMentionParams) -> (), Account;
    /// Acknowledges notifications and `readElsewhere` values the caller,
    /// subscribed with `acknowledges`, took for good.
    "notifications.ack" => NotificationsAck(AckParams) -> (), Account;
    /// A page of a room's history, going back from its newest event or from
    /// where the page before ended, looked through for messages of others
    /// that mention the user. It comes straight from the homeserver and
    /// touches no timeline.
    "room.mentions" => RoomMentions(MentionsParams) -> Mentions, Account;
    /// One message `room.mentions` found, as it reads now.
    "room.mention" => RoomMention(MentionParams) -> Mention, Account;
    /// The names besides the user ID that the names tab of `room.mentions`
    /// matches in a room, as it would match them now: for looking them up in
    /// the search index.
    "room.mentionNames" => RoomMentionNames(RoomParams) -> Vec<String>, Account;
    /// The mentions among the events of a room this device already holds,
    /// as `room.mentions` finds them in a page, without asking the
    /// homeserver: for showing at once, also offline. Says nothing of how
    /// far the history was looked through.
    "room.mentionsLoaded" => RoomMentionsLoaded(MentionsParams) -> Mentions, Account;
    /// Stops a `room.mentions` look by its `scan` name, which then fails
    /// `cancelled`.
    "room.stopMentions" => RoomStopMentions(StopMentionsParams) -> (), Account;
    /// Gets a room ready before it is opened: its live timeline is built and
    /// holds a screenful of events, so that opening it shows them at once.
    /// The UI asks when the pointer or the keyboard focus reaches a room; the
    /// rooms with the latest activity are readied without being asked for.
    "room.warm" => RoomWarm(WarmParams) -> (), Account;
    /// Searches the messages indexed on this device (see `search.rs`).
    "search.messages" => SearchMessages(SearchParams) -> SearchPage, Account;
    /// How many indexed messages a search would find.
    "search.count" => SearchCount(SearchFilter) -> SearchTotal, Account;
    /// Values a search filter can take, from what is indexed.
    "search.suggest" => SearchSuggest(SuggestParams) -> Suggestions, Account;
    /// Custom emoji reacted with in indexed messages, by shortcode.
    "search.emoji" => SearchEmoji(EmojiParams) -> EmojiAliases, Account;
    /// One indexed message, as a search would find it; no hit when it is
    /// not in the index.
    "search.message" => SearchMessage(MessageParams) -> MessageHit, Account;
    /// Picks a room to have its history indexed too, or takes that back.
    "search.pickRoom" => SearchPickRoom(PickRoomParams) -> (), Account;
    /// Deletes what is indexed of a room and takes back its pick.
    "search.forgetRoom" => SearchForgetRoom(ForgetRoomParams) -> (), Account;
    /// Deletes the whole index.
    "search.reset" => SearchReset(ResetIndexParams) -> (), Account;
    /// Turns indexing on this device on or off.
    "search.setIndexing" => SearchSetIndexing(SetIndexingParams) -> (), Account;
    /// Asks the homeserver whether the account is still in a room the
    /// backend has as joined, and if it is not, records the room as left or
    /// banned, as the sync would have. For the room on screen, which the UI
    /// asks about from time to time: some homeservers never tell the sync
    /// that the account was kicked or banned. A room command the homeserver
    /// refuses in a way that may mean the same is followed by this check
    /// without being asked. Asks nothing while the room is being checked or
    /// within half a minute of its last check, while the account is offline,
    /// or while the homeserver limits these reads; a refusal alone hides a
    /// room only when two checks in a row, half a minute apart, find it.
    "room.checkMembership" => RoomCheckMembership(RoomParams) -> (), Account;

    /// Changes settings the account keeps, for all of its devices. Answered
    /// once they are stored here; the homeserver gets them two seconds after
    /// the last change. Fails `bad_request` for a name this version does not
    /// know, or a value that is too long.
    "settings.set" => SettingsSet(SetSettingsParams) -> (), Account;
    /// Offers the account what this device has of one part, as when a
    /// device that kept its settings to itself begins to follow the account.
    "settings.offer" => SettingsOffer(OfferSettingsParams) -> SettingsOffered, Account;
    /// What the user chose where a device and the account differ, or where
    /// the account's settings cannot be read.
    "settings.choose" => SettingsChoose(ChooseSettingsParams) -> (), Account;
    "account.setData" => AccountSetData(SetAccountDataParams) -> (), Account;
    /// Moves one item of a list the user arranges. Answers once it shows in
    /// `accountData`; it is made to the list the homeserver has, for as long
    /// as that takes, and over a close of Dirac. `Session.dropped` tells of
    /// one that is refused. Fails `not_found` for a move that says nothing
    /// for the list as it is.
    "account.arrange" => AccountArrange(ArrangeParams) -> (), Account;
    /// Every account data event this device holds, of the account or of one
    /// room or space, as the running sync stored it: read from the device's
    /// store, never asked of the homeserver. Fails `not_found` for a room the
    /// account is not in.
    "account.listData" => AccountListData(ListAccountDataParams) -> Vec<AccountDataEntry>, Account;
    /// Clears the account's cache, as Clear Cache & Reload does: stops the
    /// account, drops what its stores keep that the homeserver gives again
    /// (where the sync stands, the rooms and their state, the event cache,
    /// the media cache) and starts it again to sync from nothing, keeping the
    /// session, the device's keys and identity, the send queue with the files
    /// it has still to upload, and what the backend keeps of its own. The account's streams
    /// end meanwhile and commands wait; answers once it runs again.
    ///
    /// Refused, with nothing cleared and the account running, while a file
    /// is being uploaded (`conflict`), when the homeserver cannot be reached
    /// (`network`), or when the account could not be stopped. A clear that
    /// fails once it has started leaves the account `failed` with the
    /// `clearUnfinished` attention; asking again finishes it.
    "account.clearCache" => AccountClearCache(Empty) -> (), Account;
    /// Closes the account on its homeserver for good (`POST
    /// /account/deactivate`), with `erase` as asked, sent once: never again
    /// after a refreshed token, and in a browser never after a redirect. A
    /// homeserver that asks who is there is answered by the user through
    /// `ask` (`uia`: the password, single sign-on on the homeserver's page,
    /// or whatever else it names); a user who gives up fails the command
    /// `cancelled`. One deletion of an account at a time: another asked
    /// meanwhile, from any tab, fails `conflict`. A homeserver that has no
    /// such request, as one that delegates its accounts to an OAuth 2.0
    /// provider, answers `notOffered`, before anything is asked: the account
    /// is closed on the provider's page then (`devices.accountManagement`,
    /// `deactivate`).
    ///
    /// Only the homeserver's own answers decide: a success is `closed`, and
    /// the account's removal from this device is recorded the moment it
    /// comes, then done, before the command answers (see `Deactivated`); a
    /// Matrix error that refuses the request fails the command with it, and
    /// nothing was deleted. Anything else (no answer, a gateway's error, a
    /// server error) is `unknown`, with a look at the session right after.
    "account.deactivate" => AccountDeactivate(DeactivateParams) -> Deactivated, Account;
    /// Looks at an account whose deletion got no clear answer: whether one is
    /// still being sent, the homeserver answered that it deleted it, or the
    /// account's session works (`DeletionLook`). Asks the homeserver at most
    /// once, and never ends or changes anything.
    "account.deletionCheck" => AccountDeletionCheck(Empty) -> DeletionLook, Account;
    /// Records and finishes the removal of an account whose homeserver
    /// answered that it deleted it, when `account.deactivate` could not
    /// record it (`Deactivated::Closed` with `recorded: false`): never a
    /// logout, and nothing of the sign-in is kept. Safe to repeat; answers
    /// as `account.deactivate` does, and fails `not_found` when this run of
    /// the backend heard of no such answer.
    "account.finishDeletion" => AccountFinishDeletion(Empty) -> Deactivated, Account;
    /// Records, before the provider's page that deletes accounts opens, that
    /// it opens for this sign-in (`DeletionState::OnProviderPage`), or
    /// forgets that when it did not open.
    "account.notePageDeletion" => AccountNotePageDeletion(NotePageDeletion) -> (), Account;
    /// Opens the account's recovery with its key or passphrase: this device
    /// becomes verified and can read the encrypted history. The `session`
    /// stream reports the outcome. Fails `not_found` for the key of an
    /// identity a reset replaced, before the reset's new key was kept: the
    /// device then uses the key backup that key holds, but is not verified.
    "crypto.recover" => CryptoRecover(RecoverParams) -> (), Account;
    /// Sets recovery up for an account that has none, and returns the key.
    /// After a `crypto.resetIdentity` that failed once the new identity was
    /// in place, or whose key was not kept, it makes the new identity's
    /// recovery key as that command would, `change` and all.
    "crypto.enableRecovery" => CryptoEnableRecovery(EnableRecoveryParams) -> RecoveryKey, Account;
    /// Gives the account a new identity, for someone who lost the recovery
    /// key or passphrase and has no other device to verify with: the old
    /// identity, its backup of room keys and its recovery are gone, devices
    /// and people that trusted the old identity have to verify again. Sets
    /// up recovery for the new identity and returns its key. A homeserver
    /// that asks who is there is answered by the user through `ask` (`uia`:
    /// the password, single sign-on on the homeserver's page, or whatever
    /// else it names); a user who gives up fails the command `cancelled`,
    /// and the account and the device are as they were. A homeserver that
    /// wants the reset approved in the account's settings (OAuth 2.0) gets
    /// `unsupported`, and nothing changes either.
    ///
    /// When the account had recovery, the new key comes with a `change`, and
    /// waits beside the old key: until `crypto.keepRecoveryKey` keeps it, the
    /// old key and the old key backup recover what they did, also on a new
    /// device. Keeping it gives recovery a new key backup, unless the user
    /// turned the backup off (`m.key_backup`, or the unstable
    /// `m.org.matrix.custom.backup_disabled`): this device first takes every
    /// room key of the old backup if it can read it, and the old backup is
    /// deleted only once the new one holds them all; otherwise it stays.
    /// Without recovery to keep, the new key comes without a `change`, and
    /// recovery is in place at once.
    ///
    /// If recovery cannot be set up once the new identity is in place, or the
    /// new key is not kept, the next command only makes the key again, also
    /// after the backend restarted; until then the `session` stream reads
    /// `recovery` as `disabled`, and `crypto.enableRecovery` finishes the
    /// reset too. A command that waited for another one to reset the
    /// identity fails `conflict`.
    ///
    /// The new identity's keys are uploaded once: never again after an
    /// unclear answer. When the answer is lost, the command fails and the
    /// `session` stream's `resetProgress` says where the reset stands, as the
    /// homeserver's answers show it: `checking` until one serves the new
    /// identity (`finishRecovery`) or another one (`changedElsewhere`), or
    /// the device stops waiting (`unconfirmed`). While it is `checking`, the
    /// command fails `conflict` and starts nothing: `crypto.cancelReset`
    /// first.
    "crypto.resetIdentity" => CryptoResetIdentity(ResetIdentityParams) -> RecoveryKey, Account;
    /// Stops following the reset `resetProgress` shows: the reset is
    /// forgotten, and an upload of its keys that reaches the homeserver later
    /// doesn't put them in use on this device; only a verification does. The
    /// identity in use stays, if the homeserver still has it. A reset whose
    /// identity this device holds (`finishRecovery`) is not canceled: its
    /// recovery is set up with `crypto.enableRecovery`. Fails `not_found`
    /// when `resetId` no longer names the reset recorded: another window
    /// canceled it, or started another one.
    "crypto.cancelReset" => CryptoCancelReset(CancelResetParams) -> (), Account;
    /// The new recovery key of the reset `resetProgress` shows as
    /// `finishRecovery`, as it was shown in another window, if this backend
    /// still holds it; none after a restart, when `crypto.enableRecovery`
    /// makes it again.
    "crypto.stagedRecoveryKey" => CryptoStagedRecoveryKey(Empty) -> StagedRecoveryKey, Account;
    /// Makes a new recovery key, or passphrase, and stores every secret
    /// recovery keeps under it beside the key in use, which keeps working;
    /// returns the new key and its `change`. Only on a device that holds
    /// every secret (`recovery` is `enabled`), and no reset waits for its key
    /// to be kept. `crypto.keepRecoveryKey` then puts the new
    /// key in place of the old one, which stops working, and
    /// `crypto.dropRecoveryKey` drops it. A new key neither kept nor dropped
    /// when the backend stops is dropped at its next start, unless it was
    /// being put in place: that is finished.
    "crypto.changeRecoveryKey" => CryptoChangeRecoveryKey(EnableRecoveryParams) -> RecoveryKey, Account;
    /// Puts the key of the change `crypto.changeRecoveryKey`,
    /// `crypto.resetIdentity` or `crypto.enableRecovery` returned in place of
    /// the old one, which stops opening recovery. Fails `not_found`
    /// when the key it brought opens nothing and never will, with a message
    /// for the user that says why: another change of key, made in another
    /// window or after a restart, replaced it; or it does not read every
    /// secret the old key does, or the key backup changed since, and the
    /// change was dropped, so the old key stays. Any other failure leaves the
    /// change waiting; the command can be sent again.
    "crypto.keepRecoveryKey" => CryptoKeepRecoveryKey(KeyChangeParams) -> (), Account;
    /// Drops the key of the change `crypto.changeRecoveryKey` returned; the
    /// key in use stays. Fails `not_found` as `crypto.keepRecoveryKey` does:
    /// the key in use may then be the one another change brought; and
    /// `conflict` when another window kept this key, which is the one in use
    /// then. `crypto.keepRecoveryKey` of a key kept already succeeds.
    "crypto.dropRecoveryKey" => CryptoDropRecoveryKey(KeyChangeParams) -> (), Account;
    /// The homeserver's key backup, read once, for the user to confirm
    /// deleting it with `crypto.deleteBackup`.
    "crypto.backupDeletionPlan" => CryptoBackupDeletionPlan(Empty) -> BackupDeletionPlan, Account;
    /// Deletes the key backup the user confirmed, from
    /// `crypto.backupDeletionPlan`, and nothing else: the homeserver's backup
    /// is read once more and deleted only if its version and public key are
    /// the confirmed ones; otherwise nothing is sent, and `changed` says what
    /// is there now. No account data is written: recovery, the recovery key
    /// and the account's backup setting stay. This device stops using the
    /// backup and makes no new one on its own until one is set up on it;
    /// other devices may make one when they start, while the account's
    /// backup setting is on.
    "crypto.deleteBackup" => CryptoDeleteBackup(BackupToDelete) -> BackupDeletion, Account;
    /// Sets up a new key backup for an account whose recovery has none, as
    /// after `crypto.deleteBackup`: the recovery key or passphrase opens
    /// recovery, a backup is made, its key is stored with recovery, and the
    /// account's backup setting is turned on. Fails `bad_request` for a key
    /// that opens nothing, or when the homeserver has a backup already,
    /// unless it is one this device uses and holds the key of, as after a
    /// call that failed once the backup was made: its key is then stored
    /// with recovery.
    "crypto.setUpBackup" => CryptoSetUpBackup(RecoverParams) -> (), Account;
    /// The homeserver's latest key backup, and whether this device's key
    /// opens it and it is trusted.
    "crypto.backupInfo" => CryptoBackupInfo(Empty) -> BackupInfo, Account;
    /// Fetches every room key the homeserver's current backup holds, also of
    /// rooms the account is no longer in, and imports those this device
    /// lacks; the `keyBackup` stream shows how far it has come, by room key.
    /// Fails `bad_request` when there is no backup, or when this device holds
    /// no backup key or one that does not open it. Keys are otherwise
    /// fetched when a message cannot be read.
    "crypto.restoreBackup" => CryptoRestoreBackup(Empty) -> RestoredBackup, Account;
    /// Writes the room keys this device holds to a key export file protected
    /// by a passphrase, which any Matrix client can import.
    "crypto.exportKeys" => CryptoExportKeys(ExportKeysParams) -> ExportedKeys, Account;
    /// Imports the room keys of a key export file. Fails `bad_request` when the
    /// passphrase is wrong or the file is not a key export.
    "crypto.importKeys" => CryptoImportKeys(ImportKeysParams) -> ImportedKeys, Account;
    /// Whether this device can sign in another one with a QR code: `null`
    /// where the homeserver does not offer it, or this device does not hold
    /// the account's keys.
    "devices.linkSupport" => DevicesLinkSupport(Empty) -> Option<QrLoginSupport>, Account;
    /// Signs in a new device with a QR code it scans, or shows (`scanned`).
    /// The `devices.link` stream says what the user has to do; the command
    /// finishes once the new device was handed the account's keys. Another
    /// call gives up the first.
    "devices.link" => DevicesLink(LinkDeviceParams) -> (), Account;
    /// The digits the new device shows, in the phase `enterCheckCode`.
    "devices.linkCheckCode" => DevicesLinkCheckCode(QrCheckCodeParams) -> (), Account;
    /// Gives up `devices.link`, and tells the new device.
    "devices.linkCancel" => DevicesLinkCancel(QrCancelParams) -> (), Account;
    /// Changes the name a device shows in the list of the account's devices.
    "devices.rename" => DevicesRename(RenameDeviceParams) -> (), Account;
    /// Signs devices of the account out. A homeserver that asks who is there
    /// is answered by the user through `ask` (`uia`); a user who gives up
    /// fails the command `cancelled`.
    "devices.delete" => DevicesDelete(DeleteDevicesParams) -> (), Account;
    /// Read the homeserver's device list again.
    "devices.refresh" => DevicesRefresh(Empty) -> (), Account;
    /// The pages of the account's identity provider that list the account's
    /// devices and remove each device asked for, when the homeserver
    /// publishes account management metadata (whatever way the account
    /// signed in). Opened outside the app.
    "devices.accountManagement" => DevicesAccountManagement(AccountManagementParams) -> AccountManagement, Account;
    /// Asks the account's other devices to verify this one. The
    /// `verification` stream reports how it goes; asking again gives up on
    /// the verification `replaces` names, if it is still under way, and on
    /// no other.
    "verification.request" => VerificationRequest(RequestVerificationParams) -> (), Account;
    /// Asks another user to verify the account with theirs, in a direct
    /// chat with them, made for it if there is none. The `verification`
    /// stream reports how it goes; asking again gives up on the verification
    /// `replaces` names, as `verification.request` does.
    "verification.requestUser" => VerificationRequestUser(RequestUserVerificationParams) -> (), Account;
    /// Asks one other device of the account to verify with this one, as
    /// from its row in the device list. Followed like `verification.request`.
    "crypto.requestDeviceVerification" => CryptoRequestDeviceVerification(RequestDeviceVerificationParams) -> (), Account;
    /// Whether the account vouches for a user's identity.
    "user.verification" => UserVerificationOf(UserParams) -> UserVerification, Account;
    /// Agrees to a verification another device, or another user, asked for.
    "verification.accept" => VerificationAccept(AcceptVerificationParams) -> (), Account;
    /// Compares emoji instead of scanning a QR code, in the `ready` phase.
    "verification.startSas" => VerificationStartSas(VerificationParams) -> (), Account;
    /// Hands over the QR code the other side shows, scanned in the `ready`
    /// phase. A code that is not of this verification is refused with
    /// `bad_request`.
    "verification.scan" => VerificationScan(ScanVerificationParams) -> (), Account;
    /// Says that both devices show the same, or that the other side shows
    /// that it scanned this device's code. The verification is done once
    /// both have said so.
    "verification.confirm" => VerificationConfirm(VerificationParams) -> (), Account;
    /// Ends a verification, at any point before it is done. Every command
    /// that names a verification acts on it only while it is the one the
    /// `verification` stream shows, and fails `not_found` otherwise: a
    /// verification that replaced it is never touched by a command meant
    /// for the one before.
    "verification.cancel" => VerificationCancel(CancelVerificationParams) -> (), Account;
    /// Uploads a file the host took in and returns its address. The file is
    /// stored as it is; encrypting it is up to whoever hands it over.
    "media.upload" => MediaUpload(UploadParams) -> Uploaded, Account;
    /// Stops the upload named `progress`, which then fails `cancelled`.
    "media.cancelUpload" => MediaCancelUpload(CancelUploadParams) -> (), Account;
    /// Changes the name the account shows to others. The `accounts` stream
    /// carries the new name.
    "profile.setDisplayName" => ProfileSetDisplayName(SetDisplayNameParams) -> (), Account;
    /// Changes the account's picture to an uploaded one, or removes it.
    "profile.setAvatar" => ProfileSetAvatar(SetAvatarParams) -> (), Account;
    /// Asks the homeserver for the account's own name and picture now, for
    /// a homeserver that does not tell the sync of a change and an account
    /// in no room that would: the `accounts` stream carries what it says,
    /// and the answer is the whole profile, by the names of its fields.
    /// A fetch the backend has under way answers it if it started after the
    /// ask; fails `network` when the homeserver could not be read.
    "profile.refresh" => ProfileRefresh(Empty) -> Json, Account;
    /// The device changed networks, or came back online: the connections to
    /// the homeserver are left, and the sync asks again at once.
    "session.networkChanged" => SessionNetworkChanged(Empty) -> (), Account;
    /// The times nothing came from the homeserver although the sync ran, or
    /// the sync was off, as noted on this device, oldest first: for a report
    /// of a fault.
    "session.syncStalls" => SessionSyncStalls(Empty) -> Vec<crate::session::SyncStall>, Account;
    /// Whether a message, an attachment or an edit waits in the account's
    /// send queue: it would be lost with the session. Reactions, deletions
    /// and votes do not count. Asks the homeserver nothing, and answers also
    /// once the session has ended.
    "session.anyUnsent" => SessionAnyUnsent(Empty) -> bool, Account;
    /// The user gave input (a key, a click, a touch, the wheel) in a window
    /// that shows the account; a window tells it at most about once a
    /// minute. The account is online until it has had none for the idle
    /// time (ten minutes), and idle after.
    "presence.inUse" => PresenceInUse(Empty) -> (), Account;
    /// The joined rooms this device knows a user to be in, or banned from.
    "user.rooms" => UserRoomsOf(UserParams) -> UserRooms, Account;
    /// Whose name does not tell who they are, by user ID: another of them, or
    /// a member this device knows of the room, has the same one or one that
    /// looks the same, or it looks like a user ID (`Member::name_ambiguous`).
    /// Asks the homeserver nothing.
    "user.namesShared" => UserNamesShared(NamesSharedParams) -> Vec<String>, Account;
    /// Stops showing what these users send, invites included.
    "user.ignore" => UserIgnore(UsersParams) -> (), Account;
    "user.unignore" => UserUnignore(UsersParams) -> (), Account;

    /// Gives up the verification of those of these users who have another
    /// identity than the one the user verified by hand: they are then as if
    /// never verified, until they are once more, and what was held for them
    /// is sent (`replacedPeople`). Kept on this device alone.
    "user.giveUpVerification" => UserGiveUpVerification(UsersParams) -> (), Account;

    /// What the homeserver offers, as its `/versions` answer says.
    "homeserver.features" => HomeserverFeaturesOf(Empty) -> HomeserverFeatures, Account;
    /// Hands the driver of a call one message of its widget. A few the
    /// backend answers itself: the RTC transports (from `call.transports`),
    /// avatars (as checked thumbnails), and LiveKit token requests for
    /// another room (refused). Fails `not_found` when the call is over.
    "call.fromWidget" => CallFromWidget(FromWidgetParams) -> (), Account;
    /// The RTC transports a call of the account can use.
    "call.transports" => CallTransports(Empty) -> RtcTransports, Account;
    /// Declines a call that rings: it stops ringing on every device of the
    /// account's, and the caller learns of it.
    "call.decline" => CallDecline(DeclineParams) -> (), Account;
    "raw.request" => RawRequest(RawRequestParams) -> Json, Account;
}

streams! {
    /// Every account on this device.
    "accounts" => Accounts(Empty) -> Shape::Keyed { key: "account" }, AccountSummary, App;

    "session" => SessionStream(Empty) -> Shape::Value, Session, Account;

    /// Open for as long as a window of the app can be seen, whichever account
    /// it shows and whether anyone uses it or not, and closed as soon as it is
    /// hidden. While one is open, a homeserver that is away is asked more
    /// often whether it is back, and at once when the first opens. Tells
    /// nothing itself.
    "inView" => InViewStream(Empty) -> Shape::Value, bool, Account;
    /// This device's part in the account's backup of room keys.
    "keyBackup" => KeyBackupStream(Empty) -> Shape::Value, KeyBackup, Account;
    /// Every room the account has not left.
    "rooms" => Rooms(Empty) -> Shape::Keyed { key: "roomId" }, RoomSummary, Account;
    /// Every joined space with its children.
    "spaces" => Spaces(Empty) -> Shape::Keyed { key: "roomId" }, SpaceNode, Account;
    "room" => RoomStream(RoomParams) -> Shape::Value, RoomDetails, Account;
    "timeline" => Timeline(TimelineParams) -> Shape::List, TimelineItem, Account;
    /// The threads of a room. The first snapshot is partial: the threads
    /// the device holds. The homeserver's list then adds those active last,
    /// and `threads.more` more of them; a complete snapshot follows once
    /// every thread of the list is in.
    "threads" => Threads(RoomParams) -> Shape::Keyed { key: "rootId" }, RoomThread, Account;
    "members" => Members(RoomParams) -> Shape::Keyed { key: "userId" }, Member, Account;
    /// Who spoke in a room lately and whom the account mentioned there in
    /// what it sent, newest first, as `UserRecency` says; again whenever a
    /// sync changes it.
    "mentionRecency" => MentionRecencyStream(RoomParams) -> Shape::Value, Vec<UserRecency>, Account;
    /// Every state event of one type in a room. For a type the sync does
    /// not carry, the snapshot is partial until the homeserver answered.
    "roomState" => RoomState(RoomStateParams) -> Shape::Keyed { key: "stateKey" }, RoomStateEvent, Account;
    /// Who the room shows typing, without the account itself or users it
    /// ignores, in a lasting order (newcomers last): for as long as the
    /// homeserver names them, until a message of theirs or
    /// `room.dropTyping`, and for a moment after the homeserver stopped
    /// naming them. Partial while the backend cannot say, which ends within
    /// a minute.
    "typing" => Typing(RoomParams) -> Shape::Value, Vec<String>, Account;
    /// The events of a room that read differently from the moment it is
    /// subscribed: deleted or edited, as sync brings it.
    "eventChanges" => EventChangesStream(RoomParams) -> Shape::Value, EventChanges, Account;
    /// The rooms someone is typing in, with who, without the account itself
    /// or users it ignores; a room nobody is typing in is not there. In the
    /// first minute of a backend's run the snapshot is partial, so rows keep
    /// what an earlier backend showed: a room the homeserver speaks of is
    /// said at once (an upsert, or a removal when nobody types there), and a
    /// complete snapshot follows within the minute.
    "typingRooms" => TypingRooms(Empty) -> Shape::Keyed { key: "roomId" }, RoomTyping, Account;
    /// The devices the account is logged in on.
    "devices" => Devices(Empty) -> Shape::Value, DeviceList, Account;
    /// The sign-in of a pending account with a QR code (`auth.loginQr`), or
    /// the last one; `null` when there has been none.
    "auth.qr" => AuthQrStream(Empty) -> Shape::Value, Option<QrLogin>, Account;
    /// The sign-in of another device with a QR code (`devices.link`), or the
    /// last one; `null` when there has been none.
    "devices.link" => DevicesLinkStream(Empty) -> Shape::Value, Option<QrLogin>, Account;
    /// The verification with another device of the account, or with another
    /// user, that is under way, or the last one; `null` when there has been
    /// none.
    "verification" => VerificationStream(Empty) -> Shape::Value, Option<Verification>, Account;
    /// Whether the account vouches for a user, as `user.verification` reads
    /// it, again whenever the user's identity or the account's own changes,
    /// and when a verification is done.
    "userVerification" => UserVerificationStream(UserParams) -> Shape::Value, UserVerification, Account;
    /// Those in an encrypted room whom the user verified by hand and whose
    /// identity was replaced since, by user ID: nothing encrypted goes to the
    /// room, and no call there is joined, until each is verified again or
    /// their verification given up (`user.giveUpVerification`). Nobody where
    /// only a device is new, or in a room that is not encrypted.
    "replacedPeople" => ReplacedPeopleStream(RoomParams) -> Shape::Value, Vec<String>, Account;
    /// For whom the keys of a room's history wait that were to go with an
    /// invitation from this device, by user ID: those the user verified by
    /// hand whose identity was replaced since, until each is verified again
    /// or their verification given up. `room.shareHistory` then says what
    /// became of them.
    "heldHistory" => HeldHistoryStream(RoomParams) -> Shape::Value, Vec<HeldHistory>, Account;
    /// Where the account has met a user, as `user.rooms` reads it, again
    /// whenever a sync brings a membership of the user's or of the account's
    /// or a room the account left.
    "userRooms" => UserRoomsStream(UserParams) -> Shape::Value, UserRooms, Account;
    /// Everyone who has read an event or anything after it, the account
    /// included, in the timeline the event belongs to: a thread's own, or
    /// the room's live one. Again whenever that changes.
    "readers" => ReadersStream(ReadersParams) -> Shape::Value, Vec<String>, Account;
    /// The state of the search index: whether it runs, and its rooms.
    "searchIndex" => SearchIndexStream(Empty) -> Shape::Value, IndexState, Account;
    /// The latest event to notify about, once one arrived after the first
    /// sync; `null` before.
    "notifications" => Notifications(NotificationsParams) -> Shape::Value, Option<Notification>, Account;
    /// The users whose mentions are blocked for the account, synced through
    /// account data.
    "blockedMentions" => BlockedMentionsStream(Empty) -> Shape::Value, BlockedMentions, Account;
    /// The account's notifications that were read elsewhere, as a push said
    /// while the account did not sync; `null` before.
    "readElsewhere" => ReadElsewhereStream(Empty) -> Shape::Value, Option<ReadElsewhere>, Account;
    /// The account's pusher on this device, for Settings.
    "push" => PushStream(Empty) -> Shape::Value, PushState, Account;
    /// The settings the account keeps for its user. The first value is what
    /// this device knows; nothing is asked of the homeserver.
    "settings" => SettingsStream(Empty) -> Shape::Value, AccountSettings, Account;
    /// The content of one account data event; `null` while it does not exist.
    "accountData" => AccountData(AccountDataParams) -> Shape::Value, Option<Json>, Account;
    /// Every account data event of the account, or of one room or space, by
    /// type: what `account.listData` reads, again whenever the sync brings a
    /// change. A value `account.setData` wrote on this device shows as soon
    /// as the homeserver took it, until the sync brings that type again.
    "accountDataEvents" => AccountDataEvents(ListAccountDataParams) -> Shape::Keyed { key: "type" }, AccountDataEntry, Account;
    /// The presence of users shown on screen; see `PresenceParams`. While no
    /// subscription is open, the backend asks the homeserver nothing.
    "presence" => PresenceStream(PresenceParams) -> Shape::Keyed { key: "userId" }, UserPresence, Account;
    /// What the account tells its homeserver about itself: online while
    /// the user is at Dirac (`presence.inUse`), idle (`unavailable`) while
    /// it runs and the account syncs, with or without a window. A
    /// subscription is a window that shows the account.
    "ownPresence" => OwnPresenceStream(Empty) -> Shape::Value, OwnPresence, Account;
    /// Runs the widget driver of Element Call in a room for as long as the
    /// stream is open; closing it, or the connection, ends the call's Matrix
    /// side. One call per account: fails `conflict` while another connection
    /// has one open.
    "call" => Call(CallParams) -> Shape::Value, CallUpdate, Account;
    /// The calls that ring the account now, the oldest first.
    "incomingCalls" => IncomingCalls(Empty) -> Shape::Value, Vec<IncomingCall>, Account;
    /// The emoji the user uses most, as reactions and in messages, learned
    /// from what the account sends and shared by its devices that can open
    /// the key backup.
    "recentEmoji" => RecentEmojiStream(Empty) -> Shape::Value, RecentEmoji, Account;
}
