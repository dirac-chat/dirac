// Generated from backend/protocol by `cargo run -p dirac-protocol --bin gen-ts`.
// Do not edit: change the Rust definitions and generate again.
/* eslint-disable */

export const PROTOCOL_VERSION = 55;

export type Up =
  | { t: 'req'; id: number; account?: string; signIn?: string; method: string; params: unknown }
  | { t: 'sub'; id: number; account?: string; signIn?: string; stream: string; params: unknown }
  | { t: 'unsub'; id: number }
  | { t: 'answer'; id: number; result: unknown };

export type Down =
  | { t: 'res'; id: number; ok: true; result: unknown }
  | { t: 'res'; id: number; ok: false; error: BackendError }
  | { t: 'snap'; sub: number; seq: number; data: unknown; partial?: boolean }
  | { t: 'diff'; sub: number; seq: number; ops: unknown[] }
  | { t: 'end'; sub: number; error: BackendError }
  | { t: 'ask'; id: number; req: number; kind: AskKind; data: unknown }
  | { t: 'unask'; id: number }
  | { t: 'working'; id: number }
  | { t: 'event'; account?: string; kind: string; data: unknown };

export type AskKind = keyof Asks;

/** Raw JSON, passed through untouched. */
export type JsonValue = any;

export type AcceptVerificationParams = { flowId: string,
/**
 * Whether the UI can scan a QR code with a camera.
 */
canScan: boolean, };

/**
 * One account data event: its type and its content.
 */
export type AccountDataEntry = { type: string, content: JsonValue, };

export type AccountDataParams = {
/**
 * The event type.
 */
type: string,
/**
 * Per-room account data when set, global otherwise.
 */
roomId?: string,
/**
 * Hold the first value back until the first sync response of this run
 * has been applied, so it is never what the device stored before (which
 * can lag writes of the previous run). Nothing is sent while the
 * homeserver cannot be reached.
 */
afterSync?: boolean, };

/**
 * The pages of the account's identity provider for its devices and the
 * account itself, from the homeserver's account management metadata:
 * `https` addresses of the issuer, none when the homeserver names no
 * provider or one whose metadata does not validate.
 */
export type AccountManagement = {
/**
 * The page that lists the account's devices.
 */
devices?: string,
/**
 * The page that removes each device asked for that the homeserver lists
 * now, by device ID.
 */
remove: { [key in string]: string },
/**
 * The page where the account is closed for good
 * (`org.matrix.account_deactivate`), when the provider lists that action
 * among those it supports, or lists none.
 */
deactivate?: string,
/**
 * The provider's page of the account (`org.matrix.profile` when it
 * lists that action), where whatever it offers is found.
 */
account?: string,
/**
 * The homeserver could not be asked: whether it names a provider is not
 * known.
 */
unreachable: boolean, };

export type AccountManagementParams = {
/**
 * The devices whose removal page is wanted.
 */
deviceIds: Array<string>, };

export type AccountParams = { account: string, };

export type AccountPhase = "pending" | "restoring" | "ready" | "failed";

/**
 * The `settings` stream: what this account keeps, and what of it is not
 * there and why. Said again whenever something changes.
 */
export type AccountSettings = { you: SettingsOf, youPrivate: SettingsOf, account: SettingsOf, accountPrivate: SettingsOf,
/**
 * The keywords in force, in the order they were added.
 */
keywords: Array<string>,
/**
 * The servers the account's user added to Explore Rooms, in the order
 * they were added.
 */
exploreServers: Array<string>, };

/**
 * One account as the switcher shows it. The `accounts` stream is keyed by
 * `account`.
 */
export type AccountSummary = {
/**
 * The key every stream and command names this account by: its MXID once
 * logged in, `pending:<slot>` while it is still logging in.
 */
account: string,
/**
 * Names the account's stores, and on the web its worker. Stable from
 * before login, never reused after logout.
 */
slot: string,
/**
 * The sign-in the account runs, or the one being cleaned up: an opaque
 * ID minted when the homeserver handed the session out, never used for
 * another. What a view keeps for an account belongs to one sign-in, and
 * a command or stream that names one (`signIn` on the envelope) is
 * refused once it is over. None without a session.
 */
signIn?: string, phase: AccountPhase, userId?: string, deviceId?: string,
/**
 * The homeserver's base URL.
 */
homeserver?: string, displayName?: string, avatarUrl?: string,
/**
 * A name the user gave this account on this device.
 */
label?: string,
/**
 * Position in the switcher.
 */
order: number, sync: SyncState, unread: UnreadTotals, attention?: Attention,
/**
 * Why the account is shown as ended or unable to start, as this device
 * noted it when it set that `attention`. None when nothing was noted
 * for what is shown.
 */
whyEnded?: WhyEnded,
/**
 * Prior generations whose local work belongs to this replacement.
 */
replacedSignIns?: Array<string>,
/**
 * Set from the moment the deletion of what this device stored for the
 * account's sign-in (a sign-out, a removal, a sign-in that failed) is
 * recorded until all of it is gone. Nothing signs in on the slot, nor
 * switches to it, meanwhile. The registry sets it, whatever the account
 * reports.
 */
cleaning?: Cleaning,
/**
 * A deletion of the account on its homeserver that was asked for with
 * this sign-in and whose outcome is not known to be a refusal: written
 * before the request goes out (or before the provider's page opens),
 * kept across restarts, and gone once the homeserver refused it, or
 * with the sign-in. The registry sets it, whatever the account reports.
 */
deletion?: DeletionState, };

/**
 * The stores of one account, those of its earlier sign-ins with them, in
 * bytes.
 */
export type AccountUse = {
/**
 * The account as `accounts` lists it.
 */
account: string,
/**
 * Its rooms, messages and encryption keys.
 */
rooms: number,
/**
 * The media kept as it was shown.
 */
media: number,
/**
 * The index encrypted rooms are searched in.
 */
index: number, };

/**
 * What a notifier took for good: notifications by event ID, verification
 * requests by flow ID (among `eventIds`), and `readElsewhere` values by
 * `seq`.
 */
export type AckParams = { eventIds: Array<string>, readElsewhere: number[], };

/**
 * App-level state that is not per account.
 */
export type AppState = {
/**
 * The account that was open last on this device.
 */
lastActive?: string,
/**
 * Sessions left by removals finished at the start, not told to the
 * user yet: `app.dismissSessionsLeft` forgets them once told.
 */
sessionsLeft: Array<SessionLeft>,
/**
 * Sign-ins whose stores the backend removed (a sign-out, a removal, a
 * deletion), in whichever process and tab: what the page kept of each
 * is to go too. Recorded in the same change that removed the sign-in,
 * and kept until `app.dismissRetired` names it.
 */
retired: Array<RetiredSignIn>,
/**
 * The users of every account listed now, and every sign-in any of them
 * runs, is being signed in with or cleaned up: nothing of these is
 * the page's to delete, whatever account a retired sign-in names.
 */
listedUsers: Array<string>, listedSignIns: Array<string>, };

export type ApproveAsk = { url: string, };

export type Approved = Record<symbol, never>;

export type ArrangeParams = { list: ArrangedList,
/**
 * The room, the space or the folder that is moved.
 */
item: string, to: ArrangedPlace,
/**
 * Spaces that show after those of the list without being on it, in
 * their order. They are put on it, so that they stay where they are.
 */
loose?: Array<string>, };

/**
 * A list the user arranges, kept in the account data.
 */
export type ArrangedList = "spaces" | "pinnedRooms";

export type ArrangedPlace = { "t": "out" } | { "t": "on" } | { "t": "before", other: string, } | { "t": "after", other: string, } | { "t": "into", folder: string, } | { "t": "together", other: string, folder: string, };

export type AttachmentThumbnail = { file: FileRef, mimeType: string, width: number, height: number, };

/**
 * Why an account wants the user's attention.
 */
export type Attention = "verify" | "recover" | "softLogout" | "loggedOut" | "teardownUnfinished" | "clearUnfinished" | "startFailed";

export type BackendError = { code: ErrorCode, message: string, matrix?: MatrixErrorInfo, };

/**
 * What `crypto.deleteBackup` did.
 */
export type BackupDeletion = { "kind": "deleted" } | { "kind": "changed", now: BackupDeletionPlan, };

/**
 * What `crypto.backupDeletionPlan` read on the homeserver.
 */
export type BackupDeletionPlan = { "kind": "delete" } & BackupToDelete | { "kind": "unreadable", version: string, } | { "kind": "none" };

/**
 * The homeserver's latest key backup.
 */
export type BackupInfo = {
/**
 * `null` when the homeserver has no backup.
 */
version: string | null,
/**
 * How many keys it holds.
 */
count: number | null,
/**
 * Whether the backup key this device holds opens the backup; `null`
 * when this device holds none, or there is no backup.
 */
keyMatches: boolean | null,
/**
 * Whether the backup is signed by the account's identity or a verified
 * device of the account; `null` when there is no backup.
 */
trusted: boolean | null,
/**
 * Whether Set Up Message Backup made this backup and stopped before its
 * key was saved to recovery: setting it up again finishes that.
 */
setupUnfinished: boolean, };

/**
 * A key backup on the homeserver, as `crypto.backupDeletionPlan` read it
 * for the user to confirm deleting, and as `crypto.deleteBackup` takes it
 * back.
 */
export type BackupToDelete = { version: string,
/**
 * Its public key, unpadded base64. A plan always has it; one sent
 * without it deletes nothing (`changed`, to an `unreadable` plan).
 */
publicKey?: string, };

export type BeginLogin = {
/**
 * The pending account key that the `auth.*` commands then use.
 */
account: string, };

/**
 * `accounts.beginLogin`: a blank login, for one sign-in attempt.
 */
export type BeginLoginParams = {
/**
 * A token the UI made for the attempt that will sign in on this login,
 * recorded with it: an `accounts.remove` with `abandonedLogin` and the
 * same token may end what the attempt left there, and nothing else.
 */
attempt?: string,
/**
 * The ended sign-in this attempt can replace after authenticating the
 * same user. The blank attempt owns its own slot until then.
 */
resume?: ResumeLogin, };

/**
 * The users blocked from triggering mentions, highlights, room mentions or
 * keywords for the account, sorted by user ID.
 */
export type BlockedMentions = { users: Array<string>, };

export type CallIntent = "audio" | "video";

/**
 * One device in a room's call.
 */
export type CallMember = { userId: string, deviceId: string,
/**
 * Whether its membership says it joined for a voice call.
 */
audioOnly: boolean, };

/**
 * The parameters of the `call` stream.
 */
export type CallParams = { roomId: string,
/**
 * The `widgetId` in the widget's URL: the driver only takes messages
 * that carry it.
 */
widgetId: string,
/**
 * The address the widget was loaded from.
 */
url: string,
/**
 * The ring this call answers, if it answers one: the call is refused
 * unless that ring still rings, or an earlier start of the same answer
 * (`launch`), from the same window, answered it lately and the caller is
 * still in the call it rang for.
 */
answering?: RingRef,
/**
 * The user's answer this start belongs to: the page names each press of
 * Answer anew, and every start it makes for that press (its retries, a
 * Reconnect) with the same name.
 */
launch?: string, };

/**
 * What the `call` stream carries. Each snapshot is one delivery, not a
 * state: none may be skipped.
 */
export type CallUpdate = { "t": "started", callId: string, } | { "t": "toWidget", message: string, };

/**
 * The room and event of a live alert a tab is about to show or play.
 */
export type CanDeliverParams = { roomId: string, eventId: string, };

/**
 * The parameters of `timeline.cancelEdit`.
 */
export type CancelEditParams = {
/**
 * The `editId` the edit was started with.
 */
editId: string, };

export type CancelResetParams = {
/**
 * The `resetId` of the `session` stream the user saw.
 */
resetId: number, };

export type CancelUploadParams = {
/**
 * The `progress` name of the upload.
 */
progress: string, };

export type CancelVerificationParams = { flowId: string,
/**
 * The two devices show different things, or the other side does not
 * show that it scanned this device's code: somebody may be listening
 * in.
 */
mismatch: boolean, };

/**
 * What `timeline.cancel` did.
 */
export type Cancelled = {
/**
 * False when the message could not be called back: it is being sent or
 * was sent, and shows as sent once the homeserver has it.
 */
cancelled: boolean, };

/**
 * What this host can do. The UI branches on these, never on the platform.
 */
export type Capability = "localSearch" | "pushNotifications" | "mediaCache" | "imageCompression" | "widgetDriver" | "ssoLoopback" | "mediaPrefetch";

/**
 * A value before and after a profile change.
 */
export type Change = { old?: string, new?: string, };

/**
 * `settings.choose`.
 */
export type ChooseSettingsParams = { part: SettingsPart, choice: SettingsChoice, };

/**
 * A slot whose sign-in is being deleted from this device.
 */
export type Cleaning = {
/**
 * The slot goes once it is done; otherwise it is a blank login again.
 */
removing: boolean,
/**
 * Under way now. Otherwise it stopped part way and waits to be tried
 * again (`Attention::TeardownUnfinished`): removing the account
 * finishes it.
 */
running: boolean,
/**
 * The removal of an account its homeserver answered that it deleted
 * (`account.deactivate`): nothing of it is to stay, and nothing is
 * asked of the homeserver for it.
 */
deleted: boolean, };

/**
 * Confirms a matching session returned by the authentication command.
 */
export type ConfirmRecoveryParams = { pending: string, attempt: string, };

export type CreateRoomParams = {
/**
 * The body of `POST /createRoom`, passed through as it is.
 */
request: JsonValue, };

/**
 * `account.deactivate`.
 */
export type DeactivateParams = {
/**
 * Also asks the homeserver to erase what the account sent, as far as
 * it can (the request's `erase`).
 */
erase: boolean, };

/**
 * How `account.deactivate` ended, when it did not fail. It fails only for
 * what says that nothing was deleted: the homeserver refused the request
 * with a Matrix error and the account's session worked right after
 * (`matrix`), the user gave up when asked (`cancelled`), the deletion could
 * not be recorded before it was sent (and was not sent), or a deletion of
 * the same account is under way already (`conflict`).
 */
export type Deactivated = { "t": "closed", recorded: boolean, removed: boolean, error?: string, } | { "t": "notOffered" } | { "t": "unknown", look: DeletionLook, } | { "t": "replaced" } | { "t": "refused", reason: string, };

export type DeleteDevicesParams = { deviceIds: Array<string>, };

/**
 * What a look at an account whose deletion has no clear answer finds
 * (`account.deletionCheck`, and `Deactivated::Unknown`). Only `deleted`
 * says that the account is gone; the others say what was seen, when it
 * was seen.
 */
export type DeletionLook = "underWay" | "deleted" | "open" | "sessionEnded" | "unreachable";

/**
 * What is known of a deletion of the account on its homeserver
 * (`AccountSummary::deletion`).
 */
export type DeletionState = "underWay" | "notKnown" | "confirmed" | "onProviderPage";

/**
 * What a tab may deliver of a live alert now (`notifications.canDeliver`);
 * nothing at all is `null`.
 */
export type Deliverable = {
/**
 * Set when the sender's mentions were blocked since the alert was told:
 * it goes out as an ordinary message of its room, without what named
 * the user, and with a sound or without, as such a message does there
 * now.
 */
ordinarySound?: boolean, };

/**
 * One device of the account.
 */
export type Device = { deviceId: string, displayName?: string,
/**
 * When the homeserver last heard from the device, in milliseconds.
 */
lastSeenTs?: number,
/**
 * Where from, as the homeserver recorded it.
 */
lastSeenIp?: string,
/**
 * The device this backend runs on.
 */
current: boolean,
/**
 * Whether this device knows the other's encryption keys. A device
 * without keys takes no part in encryption: it cannot be verified, and
 * nothing it asks for is answered.
 */
hasKeys?: boolean,
/**
 * Signed by the account's own identity, as this device holds it
 * verified: the account vouches for it. Read from the homeserver's
 * current answer, checked against the keys this device holds.
 */
verified?: boolean,
/**
 * The device's Ed25519 key, unpadded base64, that `verified` is about:
 * once it is known, and the same as the keys this device holds for it.
 */
ed25519Key?: string,
/**
 * The latest key lookup failed. Unknown trust fields are omitted.
 */
verificationError: boolean,
/**
 * The homeserver serves the device with another signing key than the
 * one this device holds for it: it was signed out and signed in again
 * under the same ID. Nobody verified its keys here since; verifying it
 * (`crypto.requestDeviceVerification`) takes its new keys in first.
 */
keysChanged?: boolean, };

/**
 * The account's devices and whether the homeserver's list is current.
 */
export type DeviceList = { devices: Array<Device>, status: DeviceListStatus, };

export type DeviceListStatus = "checking" | "ready" | "error";

/**
 * Why a verification with another user verified only their device.
 */
export type DeviceOnly = "noUserSigningKey" | "notSigned";

export type Direction = "back" | "forward";

export type DiscoverParams = {
/**
 * What the user typed: a server name, a URL or an MXID.
 */
server: string,
/**
 * True: whether the homeserver offers the sign-in with a QR code is not
 * asked, and `qrLogin` is left out. For a caller that knows it or does
 * not need it: Continuwuity counts the question as it does a login.
 */
withoutQr?: boolean, };

/**
 * `app.dismissRetired`: the retired sign-ins whose page data is gone.
 */
export type DismissRetired = { done: Array<RetiredSignIn>, };

/**
 * The sessions left that the UI told the user about
 * (`app.dismissSessionsLeft`): only these are forgotten, not one the backend
 * noted after the UI read the state.
 */
export type DismissSessionsLeft = { told: Array<SessionLeft>, };

/**
 * Something queued that shows no message of its own and is not sent any more.
 */
export type DroppedSend = {
/**
 * Greater than that of any before it, of an earlier run too.
 */
id: number, what: DroppedSendKind, roomId: string,
/**
 * What was reacted to, to be deleted, or the poll.
 */
eventId?: string,
/**
 * The homeserver did not refuse it, but it did not get through for as
 * long as Dirac tries.
 */
gaveUp?: boolean,
/**
 * It was not sent, as somebody in the room has another identity than the
 * one the user verified.
 */
identityReplaced?: boolean, };

export type DroppedSendKind = "reaction" | "deletion" | "vote" | "pollEnd" | "pin" | "unpin" | "spaceOrder" | "pinnedRooms";

export type EditParams = { roomId: string, focus: Focus,
/**
 * The Show Hidden Events variant of the timeline.
 */
showHidden: boolean,
/**
 * The `id` of the timeline item to edit.
 */
itemId: string,
/**
 * The new `m.room.message` content, without the relation.
 */
content: JsonValue,
/**
 * The `m.mentions` of the edit itself: whoever the edit should notify,
 * which is usually only who was not mentioned before. The mentions of
 * the content when absent.
 */
mentions?: JsonValue,
/**
 * A name for this edit, by which `timeline.cancelEdit` cancels it while
 * it has not been sent.
 */
editId?: string, };

/**
 * What `timeline.edit` did, answered once the homeserver has answered.
 */
export type Edited = {
/**
 * The edit's event ID. Absent when the message was still in the send
 * queue and was changed there.
 */
eventId?: string, };

/**
 * An event shown inside another: the target of a reply, the latest reply of
 * a thread.
 */
export type Embedded = { "t": "loading" } | { "t": "unavailable" } | { "t": "ready", event: EventSummary, };

/**
 * A custom emoji reacted with, by a shortcode it was given.
 */
export type EmojiAlias = {
/**
 * Its `mxc://` address, which is also its reaction key.
 */
key: string, shortcode: string, uses: number, latest: number, };

/**
 * Custom emoji reacted with, by shortcode.
 */
export type EmojiAliases = { items: Array<EmojiAlias>, stamp: SearchStamp, };

export type EmojiParams = {
/**
 * The rooms searched: only what was reacted there counts.
 */
rooms: Array<string>,
/**
 * Part of a shortcode, in any case.
 */
query: string,
/**
 * 100 at most.
 */
limit: number, };

export type EmojiUse = {
/**
 * The emoji without variation selectors, or a custom emoji's `mxc://`
 * address.
 */
key: string,
/**
 * What a custom emoji was called when it was used.
 */
shortcode?: string, };

/**
 * The parameters of a command or stream that takes none.
 */
export type Empty = Record<symbol, never>;

export type EnableRecoveryParams = {
/**
 * A passphrase that recovers the account as well as the key does.
 */
passphrase?: string, };

/**
 * What another device of the account did with a request this device
 * showed, which ended it here.
 */
export type EndedElsewhere = "answered" | "canceled" | "verified";

export type ErrorCode = "matrix" | "network" | "certificate" | "insecure" | "redirected" | "not_found" | "cancelled" | "unsupported" | "bad_request" | "conflict" | "storage" | "timeout" | "internal" | "encryption_pending" | "deletion_unresolved";

export type EventAtParams = { roomId: string,
/**
 * Milliseconds since the Unix epoch.
 */
ts: number,
/**
 * Which events the timeline shows a row for, by the user's settings:
 * the event found is one of them. Without it, the settings' defaults.
 */
rows?: RowRule, };

/**
 * What an event shows. Message-like events carry the raw JSON `content` of
 * their latest edit, because the SDK's typed content drops fields it does
 * not know.
 */
export type EventBody = { "t": "message", eventType: string, content: JsonValue, } | { "t": "sticker", eventType: string, content: JsonValue, } | { "t": "poll", eventType: string, content: JsonValue, poll: PollState, } | { "t": "pollEnd", eventType: string, content: JsonValue,
/**
 * The event the poll started with.
 */
pollEventId: string, } | { "t": "redacted",
/**
 * The reason given by whoever removed the event.
 */
reason?: string, } | { "t": "utd", cause: string, } | { "t": "membership", userId: string,
/**
 * What happened: `joined`, `left`, `banned`, `invited`, `kicked`...
 */
change: string, content: JsonValue,
/**
 * The member's state before this event, when the server sent it.
 */
prevContent?: JsonValue, } | { "t": "profile", userId: string, displayName?: Change, avatarUrl?: Change, } | { "t": "state", eventType: string, stateKey: string, content: JsonValue,
/**
 * The state before this event, when the server sent it.
 */
prevContent?: JsonValue, } | { "t": "callInvite" } | { "t": "rtcNotification", declinedBy: Array<string>, } | { "t": "other", eventType: string, content: JsonValue, } | { "t": "failedToParse", eventType: string, error: string, };

/**
 * One event that reads differently, with the count it was seen at.
 */
export type EventChange = { seq: number, eventId: string, };

/**
 * A look through history to stop, by its `scan` name.
 * The events of a room that read differently since the stream started:
 * deleted, or edited.
 */
export type EventChanges = {
/**
 * Counts the changes, from a number of the backend's own (`missed` at
 * first) where the stream started.
 */
seq: number,
/**
 * The latest changes, oldest first.
 */
recent: Array<EventChange>,
/**
 * The count at which changes were last missed: whoever follows reads
 * everything again when it goes up.
 */
missed: number, };

export type EventIdResult = { eventId: string, };

export type EventItem = {
/**
 * Stable and unique within the timeline; survives a local echo becoming
 * a remote event.
 */
id: string, eventId?: string, txnId?: string, sender: string, senderProfile?: UserRef,
/**
 * Who shared the keys to this event with the user when they invited
 * them to the room (MSC4268): the event's authenticity rests on them.
 */
keyForwarder?: UserRef,
/**
 * Another member of the room has the same display name as the sender.
 */
senderNameAmbiguous: boolean, ts: number, isOwn: boolean, editable: boolean, edited: boolean,
/**
 * What an edited message said before its latest edit, oldest first: its
 * original content, then the `m.new_content` of each earlier edit by its
 * sender that this device has. Empty when it was not edited.
 */
previousContents: Array<JsonValue>, canReply: boolean,
/**
 * A push rule highlighted this event for the user.
 */
highlighted: boolean,
/**
 * What in the event names the user or matches a keyword, by this
 * device's rules.
 */
matched?: Matched,
/**
 * Present on local echoes.
 */
sendState?: SendState, body: EventBody,
/**
 * In the order the first reaction of each key arrived.
 */
reactions: Array<ReactionGroup>, receipts: Array<Receipt>, inReplyTo?: InReplyTo, threadRoot?: string, threadSummary?: ThreadSummary, shield?: Shield,
/**
 * Messages are missing just before this one: the room was away for
 * longer than a sync reaches while it was shown, and kept what it showed.
 * `timeline.fillGap` with this event loads them.
 */
gapBefore?: boolean,
/**
 * Replies of the thread may be missing just after this one, the newest
 * loaded: a sync skipped part of the room and brought none of them.
 * `timeline.fillGap` with this event and `after` loads them.
 */
gapAfter?: boolean, };

export type EventParams = { roomId: string, eventId: string,
/**
 * `event.item` only: read the event from the homeserver as it is now
 * (its latest edit and a redaction applied), not from this device's
 * copies, which may predate them.
 */
fresh?: boolean, };

/**
 * An event reduced to what a preview needs.
 */
export type EventSummary = { eventId?: string, sender: string, senderProfile?: UserRef, ts: number, body: EventBody,
/**
 * A local echo that has not reached the server yet.
 */
local: boolean,
/**
 * A local echo that could not be sent.
 */
failed: boolean,
/**
 * What the timeline warns about the sender's authenticity, for the
 * latest event of a room (`RoomSummary::latest`): a preview then says
 * nothing of the event. Absent when it warns of nothing, and in every
 * other summary.
 */
shield?: Shield, };

export type ExportKeysParams = {
/**
 * Protects the export; importing it asks for it again.
 */
passphrase: string,
/**
 * Leave the export in this file instead of the reply: one the apps
 * reserved for the page (`reserve_file` of `backend/host-tauri`), which
 * their `save` then writes where the user picks. The export never
 * reaches the UI then. Fails `not_found` when the host reserved no such
 * file.
 */
into?: FileRef, };

export type ExportedKeys = {
/**
 * The export, without `into`: the text of a key export file, in the
 * format every Matrix client reads.
 */
data?: string, };

/**
 * A file the UI handed to the host. The bytes do not travel in the
 * protocol: each host has its own way to take them in, and gives the UI
 * this reference to name them in a command. A file is used once.
 */
export type FileRef = {
/**
 * The name the host gave the file when it took it in.
 */
id: string, };

export type FillGapParams = { roomId: string, focus: Focus,
/**
 * The Show Hidden Events variant of the timeline.
 */
showHidden: boolean,
/**
 * The event of the item marked `gapBefore`, or `gapAfter`.
 */
eventId: string,
/**
 * The gap is the one after the event (`gapAfter`).
 */
after: boolean, count: number, };

/**
 * Which timeline of a room. Every timeline command names the timeline it
 * acts on the same way the stream was opened.
 */
export type Focus = { "t": "live" } | { "t": "event", eventId: string, } | { "t": "thread", rootId: string, } | { "t": "pinned" };

export type ForgetRoomParams = { roomId: string, };

/**
 * A message that mentions the user, where it is in the room.
 */
export type FoundMention = { eventId: string, ts: number, };

/**
 * The parameters of `call.fromWidget`.
 */
export type FromWidgetParams = {
/**
 * The `callId` the `call` stream started with.
 */
callId: string,
/**
 * The widget's message, JSON as the widget posted it.
 */
message: string, };

export type GapFilled = {
/**
 * The gap is gone: nothing is missing there any more.
 */
closed: boolean, };

export type GetStateParams = { roomId: string, type: string,
/**
 * One event when set, every event of the type otherwise.
 */
stateKey?: string,
/**
 * Fails, rather than answer from what this device has stored, when the
 * homeserver cannot be asked for state of a type it does not sync: for
 * a caller that must not take "none could be read" for "there is none".
 */
complete?: boolean, };

/**
 * The state of one type of many rooms, asked of the homeserver in a few
 * requests rather than one per room. Fails when any room's could not be
 * read: for a caller that must not take "none could be read" for "there is
 * none". Only for types the sync leaves out.
 */
export type GetStatesParams = { roomIds: Array<string>, type: string, };

/**
 * A kind of content a message can have.
 */
export type HasKind = "image" | "video" | "audio" | "file" | "location" | "sticker" | "poll" | "url";

/**
 * Somebody whose keys of a room's history waited for the user's word on their
 * identity (`heldHistory`), and where they stand: `identityReplaced` while
 * they wait, `failed` or `sentInPart` between two tries once the user
 * decided, `tooLate` for a while where that came too late. Once the keys went
 * the person is no longer listed.
 */
export type HeldHistory = { userId: string, share: HistoryShare, };

/**
 * The result of `app.hello`, the first command a UI sends.
 */
export type Hello = { protocolVersion: number, host: HostKind, capabilities: Array<Capability>, };

export type HelloParams = {
/**
 * The protocol version the UI was built against.
 */
protocolVersion: number, };

/**
 * What became of the keys of a room's encrypted history sent to a user, by
 * `room.invite` or `room.shareHistory`. Only `sent` and `noKeys` are done;
 * `room.shareHistory` tries the others again, but for `tooLate`, and has what
 * became of keys that waited (`identityReplaced`).
 */
export type HistoryShare = { "t": "sent", devices: number, } | { "t": "noKeys" } | { "t": "sentInPart", devices: number, error: string, } | { "t": "failed", error: string, } | { "t": "identityReplaced" } | { "t": "tooLate" };

/**
 * How far a room's history is indexed.
 */
export type HistoryState = "notPicked" | "fetching" | "retrying" | "complete" | "incomplete";

/**
 * `homeserver.features`: what the account's homeserver offers, for the
 * features the UI shows only where they work.
 */
export type HomeserverFeatures = {
/**
 * Rooms can be reported to the homeserver's admins (Matrix 1.13).
 */
reportRoom: boolean,
/**
 * Only at the unstable endpoint of MSC4151, the proposal before 1.13:
 * `/_matrix/client/unstable/org.matrix.msc4151/rooms/{roomId}/report`
 * instead of `/_matrix/client/v3/rooms/{roomId}/report`.
 */
reportRoomUnstable: boolean, };

/**
 * What kind of process the backend runs in.
 */
export type HostKind = "web" | "native" | "bouncer";

/**
 * What v1.9.3 kept in the browser of one account's emoji usage, for
 * `emoji.importUsage`.
 */
export type ImportEmojiUsageParams = { entries: Array<KeptEmojiUsage>, };

export type ImportKeysParams = {
/**
 * The passphrase the export was made with.
 */
passphrase: string,
/**
 * The key export file, handed to the host.
 */
file: FileRef, };

export type ImportedKeys = {
/**
 * Keys this device did not have, or had in a worse form.
 */
imported: number,
/**
 * Every key in the export.
 */
total: number, };

/**
 * Which room a window has in front of the user: shown, in focus, and
 * somebody at it.
 */
export type InFrontParams = {
/**
 * Names the window among those of the backend.
 */
window: string,
/**
 * None: no room, or nobody at the window.
 */
roomId?: string, };

export type InReplyTo = { eventId: string, event: Embedded, };

/**
 * A call someone rings the account for: the `incomingCalls` stream carries
 * those that ring now.
 */
export type IncomingCall = { roomId: string,
/**
 * Who rings.
 */
sender: string,
/**
 * Their name in the room, as a notification's `senderName`.
 */
senderName?: string,
/**
 * The address of their picture there.
 */
senderAvatarUrl?: string,
/**
 * The caller's device, whose call rings.
 */
callerDevice: string,
/**
 * When that device's membership in the call began, in milliseconds
 * since the epoch: the device starting the call again makes another.
 */
generation: number,
/**
 * The ring's notification event.
 */
notification: string,
/**
 * What the caller means the call for, when they say.
 */
intent?: CallIntent,
/**
 * When it stops ringing, in milliseconds since the epoch.
 */
expiresTs: number, };

export type IndexGap = { id: number, token: string | null, stopEvent: string, stopTs: number, };

/**
 * The room's current history position and retry state.
 */
export type IndexProgress = { headEvent: string | null, headTs: number | null, backToken: string | null, failures: number, retryAt: number | null, pendingGaps: number, nextGap: IndexGap | null, };

/**
 * The state of the index, for the `searchIndex` stream.
 */
export type IndexState = {
/**
 * Whether messages are being indexed on this device.
 */
enabled: boolean,
/**
 * Whether a choice to index or not was made for this account; until
 * it is, nothing is indexed (`search.setIndexing` with `onlyIfUnset`).
 */
settled: boolean,
/**
 * Why the index cannot be used here, when it cannot.
 */
unavailable?: IndexUnavailable,
/**
 * Whether a list of rooms has been read. It can still be shown while
 * the index is temporarily unavailable.
 */
roomsKnown: boolean,
/**
 * The index status of joined rooms with indexed messages or picked,
 * by room ID. Withholding search results does not remove a room's
 * status from this list.
 */
rooms: Array<IndexedRoom>,
/**
 * The revision and session reads are shown under (`SearchStamp`).
 */
stamp: SearchStamp,
/**
 * Rooms withheld from every read until the index applied redactions
 * of theirs.
 */
withheld: number, };

export type IndexUnavailable = "opening" | "noStorage" | "failed" | "unreadable" | "newer" | "busy";

export type IndexedRoom = { roomId: string,
/**
 * How many messages of the room are indexed.
 */
messages: number,
/**
 * Whether its history is wanted (see `search.pickRoom`).
 */
picked: boolean, history: HistoryState,
/**
 * When the oldest indexed message was sent.
 */
oldest?: number,
/**
 * When the newest indexed message was sent.
 */
newest?: number,
/**
 * Messages seen that this device cannot read yet; they go in when
 * their keys arrive.
 */
waitingForKeys: number,
/**
 * What went wrong last while fetching, while it is retried.
 */
error?: string,
/**
 * Messages this device let go unread: they waited too long for their
 * keys. They come back only if the room's index is deleted and its
 * history fetched again.
 */
missing: number, progress: IndexProgress, };

/**
 * What an invite did besides inviting.
 */
export type InviteResult = {
/**
 * What became of the keys of the room's encrypted history, when the
 * invite was to share them; absent when the room's history is not for
 * new members.
 */
history?: HistoryShare, };

export type ItemParams = { roomId: string, focus: Focus,
/**
 * The Show Hidden Events variant of the timeline.
 */
showHidden: boolean, itemId: string, };

export type JoinParams = { idOrAlias: string, via: Array<string>, };

/**
 * One value v1.9.3 kept, by its name after the account's part of the key:
 * a journal (`chat.dirac.emoji_usage.v1.<writer>.<n>`) or `floor`.
 */
export type KeptEmojiUsage = { name: string,
/**
 * As v1.9.3 kept it, parsed.
 */
value: JsonValue, };

/**
 * The `keyBackup` stream: this device's part in the account's backup of room
 * keys on the homeserver.
 */
export type KeyBackup = { state: KeyBackupState,
/**
 * Room keys of this device that are not in the backup yet, while they
 * are being uploaded; 0 once all are in.
 */
waiting: number,
/**
 * The last upload failed. It is tried again when new keys arrive.
 */
uploadFailed: boolean,
/**
 * How far the first restore of the key backup on this device has come,
 * or one that was asked for: there from the moment the first one is due
 * until every key is here, also while a try that failed on its way
 * waits for the next (0 of 0). What is restored by itself later does not
 * show here.
 */
restore?: RestoreProgress,
/**
 * A key backup was restored to its end since this device signed in. It
 * stays so: a new backup is restored by itself, and the key of a
 * message that cannot be read is fetched on its own.
 */
restored: boolean,
/**
 * A Recovery Key is opening the account's recovery now: the backup's
 * key may still be on its way.
 */
recovering: boolean,
/**
 * The last restore or check for a restorable backup failed.
 */
restoreFailed: boolean,
/**
 * Counts from a completed restore with unreadable entries.
 */
restorePartial?: PartialBackupRestore,
/**
 * Why the last restore or its preflight check failed.
 */
restoreError?: string,
/**
 * Whether the homeserver currently has a backup, once checked.
 */
backupAvailable?: boolean,
/**
 * An error after a Recovery Key already verified this device.
 */
recoveryError?: string, };

/**
 * Where this device stands with the key backup.
 */
export type KeyBackupState = "unknown" | "creating" | "enabling" | "resuming" | "enabled" | "downloading" | "disabling";

export type KeyChangeParams = {
/**
 * The `change` of the `RecoveryKey` the user was shown.
 */
change: string, };

/**
 * One change to a keyed stream. A value carries its own key, so `upsert`
 * replaces the whole object stored under it.
 */
export type KeyedOp<T> = { "op": "upsert", value: T, } | { "op": "remove", key: string, };

/**
 * How a keyword is found in the text.
 */
export type KeywordMatch = "wholeWord" | "substring";

/**
 * The level of ordinary messages by the kind of room.
 */
export type LevelDefaults = { dm: MessageLevel, encryptedDm: MessageLevel, room: MessageLevel, encryptedRoom: MessageLevel, };

export type LinkDeviceParams = {
/**
 * Names the attempt: a random string.
 */
attempt: string,
/**
 * The code the new device shows, as the camera read it, byte by byte;
 * none to show one here.
 */
scanned?: Array<number>, };

/**
 * `account.listData` and the `accountDataEvents` stream: the account data
 * this device holds, of the account or of one room or space.
 */
export type ListAccountDataParams = {
/**
 * A room's or a space's account data when set, the account's global
 * account data otherwise.
 */
roomId?: string, };

export type ListNotificationsParams = {
/**
 * Where to go on from: the `nextToken` of the page before.
 */
from?: string,
/**
 * How many to ask the homeserver for, 100 at most.
 */
limit: number,
/**
 * Only the ones the push rules mark as naming the user.
 */
onlyHighlights: boolean, };

/**
 * One change to a list stream. The operations are those of the SDK's
 * `VectorDiff`, so list streams are forwarded almost unchanged.
 */
export type ListOp<T> = { "op": "append", values: Array<T>, } | { "op": "clear" } | { "op": "pushFront", value: T, } | { "op": "pushBack", value: T, } | { "op": "popFront" } | { "op": "popBack" } | { "op": "insert", index: number, value: T, } | { "op": "set", index: number, value: T, } | { "op": "remove", index: number, } | { "op": "truncate", length: number, } | { "op": "reset", values: Array<T>, };

/**
 * An event the homeserver's push rules notified about, from its record of
 * them.
 */
export type ListedNotification = { roomId: string,
/**
 * Whether the account has read past the event.
 */
read: boolean,
/**
 * When the homeserver made the notification, in milliseconds.
 */
ts: number, highlight: boolean,
/**
 * The full event, decrypted where this device has the key.
 */
event: JsonValue,
/**
 * The sender as the room knows them, when it does.
 */
senderName?: string, senderAvatarUrl?: string,
/**
 * The event the homeserver notified about, when `event` is another:
 * the message an edit changed, shown as it reads with the edit. Whether
 * the notification is still unread is a question about this event.
 */
notifiedEventId?: string, };

/**
 * The result of a successful login: the account's permanent key.
 */
export type LoggedIn = {
/**
 * The MXID, which replaces the pending key from here on; or, when
 * `switched`, the key of the account this device had already.
 */
account: string,
/**
 * This device's session of the account; empty when `switched` to an
 * account whose device is not known yet.
 */
deviceId: string,
/**
 * The account was signed in on this device already, as another of its
 * accounts: the session the login made was ended, the pending account
 * stays a blank login, and the UI goes to the existing account.
 */
switched: boolean,
/**
 * When `switched`: the homeserver could not yet be told to end the
 * session the login made. The backend tries again each time it
 * starts; until then the account lists a device nobody uses.
 */
sessionLeft: boolean,
/**
 * The homeserver authenticated the ended account's user. The new
 * session is still staged on the pending account.
 */
recovery?: ResumeLogin, };

/**
 * `Debug` leaves the secrets out; see `redact`.
 */
export type LoginPasswordParams = {
/**
 * The server to log in to, as it was given to `auth.discover`.
 */
server: string,
/**
 * A localpart, an MXID, or an email address.
 */
user: string, password: string,
/**
 * The device's display name.
 */
deviceName?: string, };

export type LoginQrParams = {
/**
 * Names the attempt: a random string.
 */
attempt: string,
/**
 * The server to log in to, as it was given to `auth.discover`, to show
 * a code. A scanned code names its own.
 */
server: string,
/**
 * The code the other device shows, as the camera read it, byte by byte;
 * none to show one here.
 */
scanned?: Array<number>,
/**
 * The device's display name.
 */
deviceName?: string, };

export type LoginSsoParams = {
/**
 * The server to log in to, as it was given to `auth.discover`.
 */
server: string, idpId?: string, action?: SsoAction, deviceName?: string, };

/**
 * `Debug` leaves the secrets out; see `redact`.
 */
export type LoginTokenParams = {
/**
 * The server to log in to, as it was given to `auth.discover`.
 */
server: string, token: string, deviceName?: string, };

export type MarkReadParams = { roomId: string, focus: Focus,
/**
 * The Show Hidden Events variant of the timeline.
 */
showHidden: boolean,
/**
 * Send a private read receipt instead of a public one.
 */
private: boolean,
/**
 * The newest event the user has seen: the room is read up to it, and
 * events after it that the timeline shows stay unread. Events after it
 * that the timeline has no row for are read with it. Without it the
 * whole timeline is read (Mark as Read, Escape).
 */
upTo?: string,
/**
 * With `up_to`: how long ago it was seen, in milliseconds. A room marked
 * unread since stays marked, though the read comes only now.
 */
seenAgo?: number, };

export type MarkRoomReadParams = { roomId: string,
/**
 * Send a private read receipt instead of a public one.
 */
private: boolean,
/**
 * Mark the room's own timeline read, up to its latest event, whatever
 * its threads hold: what marking a whole list of rooms read does. A
 * single room is marked read with its threads too.
 */
mainOnly: boolean,
/**
 * Leave the room's manual unread mark as it is, as the Inbox's Mark as
 * Read does; otherwise marking the room read clears it.
 */
keepMarkedUnread?: boolean, };

export type MarkRoomsReadParams = { roomIds: Array<string>, private: boolean, };

/**
 * A kind of message that names the user.
 */
export type MatchKind = "userMention" | "displayName" | "username" | "roomMention" | "atRoom" | "keyword";

/**
 * What in an event names the user or matches one of their keywords, as
 * this device's rules see it.
 */
export type Matched = {
/**
 * The kinds that matched and are not turned off for the room; never
 * empty: where every kind that matched is turned off, nothing is said.
 */
kinds: Array<MatchKind>,
/**
 * The keywords found, as the user wrote them in the settings.
 */
keywords: Array<string>, };

export type MatrixErrorInfo = { errcode: string, status: number, retryAfterMs?: number, };

/**
 * One member of a room. The `members` stream is keyed by `userId`.
 */
export type Member = { userId: string, displayName?: string, avatarUrl?: string, membership: Membership,
/**
 * Absent for a room creator with unlimited power.
 */
powerLevel?: number,
/**
 * The name does not say who this is: another member who is in the room,
 * invited or asking to join has the same one or one that looks the same
 * (`same_name`), or it looks like a user ID.
 */
nameAmbiguous: boolean,
/**
 * For those who share a name: the first of them by user ID, the same
 * for each, so that the others are found by it. Absent where nobody
 * else has the name.
 */
sameName?: string, ignored: boolean,
/**
 * Who set the membership, when it was someone other than the member:
 * for a member who left, the one who removed them (a kick, as long as
 * the membership says left).
 */
changedBy?: string,
/**
 * When the membership was set: the time of its event on the homeserver,
 * in milliseconds. Absent where only an invitation's stripped state is
 * known.
 */
membershipTs?: number, };

export type MemberActionParams = { roomId: string, userId: string, reason?: string, };

export type MemberParams = { roomId: string, userId: string, };

export type Membership = "joined" | "invited" | "knocked" | "left" | "banned";

/**
 * The message as a timeline shows it, while it mentions the user; absent
 * once it was deleted, edited not to, or its sender is ignored.
 */
export type Mention = { item?: EventItem,
/**
 * As for the reads of the search index: a card is shown under the
 * stamp its message was read under only (`SearchStamp`).
 */
stamp: SearchStamp,
/**
 * The room is not to be shown now: left, or withheld until the search
 * index applied a redaction. The message may still mention the user;
 * it is read again under a newer stamp.
 */
withheld: boolean, };

/**
 * One message that `room.mentions` found, to read as it is now.
 */
export type MentionParams = { roomId: string, eventId: string,
/**
 * As for `room.mentions`.
 */
names: boolean, };

/**
 * What a page of history held for `room.mentions`.
 */
export type Mentions = {
/**
 * The messages of others that mention the user as they read now (with
 * their latest edit), newest first: those of the page, and those older
 * than it that one of its edits makes mention the user. Edits are not
 * listed apart from what they edit. `room.mention` reads one.
 */
found: Array<FoundMention>,
/**
 * How many events the page held, short of `until`.
 */
scanned: number,
/**
 * How many of them this device could not decrypt.
 */
undecryptable: number,
/**
 * The newest event of the page.
 */
newest?: string,
/**
 * When the oldest event of the page was sent.
 */
oldestTs?: number,
/**
 * Where the next page goes on from. Absent when the page got to
 * `until`, and at the start of the room's history: a page may hold
 * nothing and still have more behind it.
 */
end?: string,
/**
 * The page got to `until`.
 */
reached: boolean,
/**
 * Events the page deletes or edits that it does not hold, or that are
 * edits themselves: what was found before may read differently now.
 */
changed: Array<string>,
/**
 * The names that counted besides the user ID: the user's display name in
 * the room and their user name, with `names`; none without.
 */
names: Array<string>, };

/**
 * A page of a room's history to look through for messages that mention the
 * user.
 */
export type MentionsParams = { roomId: string,
/**
 * Also count the user's display name in the room and their user name
 * where the text has them as whole words.
 */
names: boolean,
/**
 * Where to go on from: the `end` of the page before. Without it the
 * page starts at the room's newest event.
 */
from?: string,
/**
 * An event an earlier page looked at: the page ends short of it, and
 * says that it got there.
 */
until?: string,
/**
 * How many events to ask the homeserver for, 1000 at most. It may
 * answer with fewer.
 */
limit: number,
/**
 * A name for this look, by which `room.stopMentions` stops it.
 */
scan?: string, };

/**
 * One indexed message, absent when it is not in the index or not to be
 * shown.
 */
export type MessageHit = { hit?: SearchHit, stamp: SearchStamp, };

/**
 * What an ordinary message (one that does not mention the user) does.
 */
export type MessageLevel = "notifyLoud" | "notifySilent" | "showUnread" | "ignore";

export type MessageParams = { roomId: string, eventId: string,
/**
 * The filters to check against this row for Developer Tools.
 */
debugFilter?: SearchFilter, };

/**
 * Mutes a room for the account, or unmutes it.
 */
export type MuteRoomParams = { roomId: string, muted: boolean, };

/**
 * People as they are shown together, by the names shown.
 */
export type NamesSharedParams = {
/**
 * The room whose members they are among, if they are.
 */
roomId?: string, people: Array<UserRef>, };

/**
 * `account.notePageDeletion`.
 */
export type NotePageDeletion = {
/**
 * The sign-in the page shows: nothing is recorded for another.
 */
signIn: string,
/**
 * True before the provider's page opens; false when it did not open
 * after all (the user declined, or it could not open), which forgets
 * what was recorded.
 */
opening: boolean, };

/**
 * One event to notify about. The `notifications` stream carries the latest
 * one: every new value is a new notification, and the value a subscription
 * starts with is `null`, so that nothing is announced twice.
 *
 * An invitation a push brought (while the account does not sync) is one
 * too: `type` `m.room.member`, `content` `{ "membership": "invite" }`,
 * `sender` the user who invited, and `roomName`; it never asks for the
 * message sound (`sound` false).
 *
 * The backend matched the event against this device's rules
 * (`notifications.setRules`): the event notifies. The UI decides whether to
 * show it: the room may be on screen, and notifications or their sound may
 * be turned off on this device.
 */
export type Notification = { roomId: string, eventId: string, sender: string,
/**
 * The sender's display name in the room, when the room knows it.
 */
senderName?: string,
/**
 * The type of the event; `m.room.encrypted` for one this device could
 * not decrypt.
 */
type: string,
/**
 * The content of the event, decrypted; for an edit, the edit's own.
 */
content: JsonValue,
/**
 * The rules ask for a sound.
 */
sound: boolean,
/**
 * The event pings the user: it mentions them, matches a keyword, or
 * the room sets every message to.
 */
highlight: boolean,
/**
 * What in the event matched, when something did.
 */
matched?: Matched,
/**
 * When the event was sent (its `origin_server_ts`), in milliseconds
 * since the epoch, when it says.
 */
ts?: number,
/**
 * What the timeline would warn about the sender's authenticity, when it
 * warns: the notification then leaves out what the event says
 * (`content` is empty), and names only the sender and the room.
 */
shield?: Shield,
/**
 * Rises with every notification the account sends, in this run of the
 * backend, a notification sent again included. A room whose unread
 * state says it is read with `told` at or above it has read it
 * (`Unread::told`): it is old news, whenever it arrives.
 */
seq?: number,
/**
 * The room's name as this device knows it, when it does: for a room
 * this device does not show yet (an invitation, a room joined on
 * another device), what a notifier names the room by.
 */
roomName?: string,
/**
 * What a notification says of the message: its text, what kind of
 * message it is ("Sent an image"), "Encrypted message" for one this
 * device cannot read yet, or "New message" where nothing of it is to
 * be shown. Empty for an invitation.
 */
text: string, };

export type NotificationMode = "all" | "mentionsAndKeywords" | "mute";

/**
 * A page of the homeserver's record of notifications, newest first.
 */
export type NotificationsPage = { notifications: Array<ListedNotification>, nextToken?: string, };

/**
 * The `notifications` stream's parameters.
 */
export type NotificationsParams = {
/**
 * This subscriber acknowledges what it takes (`notifications.ack`): a
 * notifier that keeps a record of what it showed. A push for the
 * account counts as handled only once such a subscriber acknowledged
 * what it produced.
 */
acknowledges?: boolean, };

/**
 * A message the homeserver notified about: its room, its own event ID
 * (an edit's own, not the message it edits), and the thread it is a reply
 * in, if any.
 */
export type NotifiedMessage = { roomId: string, eventId: string, threadRootId?: string,
/**
 * When it was sent (its `origin_server_ts`), where the caller has it.
 */
sent?: number, };

export type OfferOutcome = "given" | "joined" | "differs" | "waits";

/**
 * `settings.offer`: everything this device has of one part.
 */
export type OfferSettingsParams = { part: SettingsPart, values: Array<OfferedSetting>,
/**
 * Written at a random moment within some hours, not at once: several
 * accounts that write the same in the same second show that they are
 * one person's.
 */
later?: boolean, };

/**
 * A value this device has and offers to the account.
 */
export type OfferedSetting = { key: string, value: JsonValue,
/**
 * It differs from the default, or the user is known to have chosen it.
 */
chosen: boolean,
/**
 * How long ago it was changed, in milliseconds, when that is known.
 */
age?: number, };

/**
 * What the account last told its homeserver about itself.
 */
export type OwnPresence = { presence: PresenceState,
/**
 * The homeserver keeps no presence: nobody sees anyone's, and the
 * backend no longer asks, but now and then whether that changed.
 */
disabled: boolean,
/**
 * The homeserver has refused what the backend tells it about the
 * account, or not answered, or gone on as before, for minutes: others
 * may see the account as offline while it is in use.
 */
untold: boolean, };

export type PaginateParams = { roomId: string, focus: Focus,
/**
 * The Show Hidden Events variant of the timeline.
 */
showHidden: boolean, dir: Direction, count: number, };

export type Paginated = {
/**
 * No more events exist in that direction.
 */
reachedEnd: boolean, };

/**
 * Entries a complete restore could not import.
 */
export type PartialBackupRestore = {
/**
 * Number of entries in the backup.
 */
total: number,
/**
 * Number of entries that could not be read.
 */
failed: number, };

export type PickRoomParams = { roomId: string,
/**
 * Whether the room's history is to be searchable too: fetched, and
 * kept complete. Taking it back stops fetching and keeps what is in.
 */
picked: boolean, };

export type PollAnswer = { id: string, text: string, };

export type PollState = { question: string,
/**
 * `disclosed` or `undisclosed`: an undisclosed poll shows its votes only
 * once it ended, and never who cast them. A kind not known is
 * undisclosed.
 */
kind: string, maxSelections: number, answers: Array<PollAnswer>,
/**
 * How many chose each answer, and who, in the order of the answers.
 * Empty while an undisclosed poll is open; who chose is never told of an
 * undisclosed poll.
 */
votes: Array<PollVotes>,
/**
 * How many people voted; 0 while an undisclosed poll is open.
 */
voterCount: number,
/**
 * The answers the account itself chose.
 */
ownAnswers: Array<string>,
/**
 * How many events referring to the poll, votes perhaps, couldn't be
 * decrypted; 0 while an undisclosed poll is open.
 */
unreadable: number,
/**
 * Reading the votes the homeserver has for the poll failed: those read
 * so far count.
 */
incomplete: boolean,
/**
 * Whether the account may still change the poll: it made the poll, which
 * is open, and nobody voted, every vote known.
 */
editable: boolean,
/**
 * When the poll ended: the earliest end sent by its creator or by
 * someone who may remove it. Ends by anyone else are left out.
 */
endTs?: number,
/**
 * Who sent the end that counts.
 */
endedBy?: string,
/**
 * The event of the end that counts; absent while it is this device's
 * own end the homeserver has not acknowledged.
 */
endEventId?: string, hasBeenEdited: boolean, };

export type PollVotes = { answerId: string, count: number,
/**
 * Who chose it; empty for an undisclosed poll.
 */
voters: Array<string>, };

/**
 * What links an account's pre-fetch may ask the homeserver about, from the
 * user's link-preview and media auto-load settings. Everything stays off
 * until the UI tells the backend otherwise.
 */
export type PrefetchLinkPreviews = {
/**
 * Unencrypted rooms: true only when link previews and media auto-load are
 * both on.
 */
plain: boolean,
/**
 * Encrypted rooms: true only when the account explicitly switched
 * encrypted link previews on and media auto-load is on.
 */
encrypted: boolean,
/**
 * Rooms where per-room media auto-load is off: never ask about links or
 * fetch their pictures before the user clicks.
 */
excludedRooms: Array<string>,
/**
 * Senders whose media is hidden by the per-user filter: never ask about
 * their links or fetch their pictures before the user clicks.
 */
excludedSenders: Array<string>, };

/**
 * Why nothing is fetched now, when the feature is on.
 */
export type PrefetchPause = { "t": "limitReached", until: number, } | { "t": "metered" } | { "t": "battery" };

/**
 * The period the network limit counts in, by the calendar of the machine
 * the backend runs on.
 */
export type PrefetchPeriod = "hour" | "day" | "week" | "month";

/**
 * What one of the cache's pools holds.
 */
export type PrefetchPool = { bytes: number,
/**
 * How much it may hold.
 */
budget: number, items: number, };

export type PrefetchSettings = {
/**
 * Off unless the user switches it on.
 */
enabled: boolean,
/**
 * Bytes kept of pictures, their thumbnails included.
 */
pictureStorage: number,
/**
 * The largest picture fetched; none for any.
 */
pictureLimit?: number,
/**
 * Whether videos are fetched too (their posters always are).
 */
videos: boolean,
/**
 * The largest video fetched.
 */
videoLimit: number,
/**
 * Bytes kept of videos, apart from pictures.
 */
videoStorage: number,
/**
 * The most received in a period; none for no limit.
 */
networkLimit?: number, networkPeriod: PrefetchPeriod,
/**
 * Whether public rooms with many members are fetched from too.
 */
largePublicRooms: boolean, };

/**
 * `prefetch.state`.
 */
export type PrefetchState = { settings: PrefetchSettings,
/**
 * Received in the current period of `settings.networkPeriod`.
 */
used: number,
/**
 * Fetched thumbnails.
 */
thumbnails: PrefetchPool,
/**
 * Thumbnails made here.
 */
generated: PrefetchPool,
/**
 * Pictures and stickers.
 */
pictures: PrefetchPool, videos: PrefetchPool,
/**
 * Whether thumbnails of encrypted pictures sent without one are made
 * here.
 */
makesThumbnails: boolean, paused?: PrefetchPause, };

/**
 * What to keep up to date. A subscription with a room stands for its
 * member list, open on screen: every joined member is asked about, a few
 * at a time, and the stream carries each answer. A subscription with
 * `users` stands for those users shown right now (a profile, the rows of a
 * list that are in view): they are asked about first, and again while they
 * are shown. Users the homeserver has not been asked about yet are left out
 * of the stream until it answers.
 */
export type PresenceParams = { roomId?: string, users?: Array<string>, };

/**
 * A user's presence. `unknown` until the homeserver said, and when it
 * keeps no presence for the user or does not show it to the account.
 */
export type PresenceState = "online" | "unavailable" | "offline" | "unknown";

/**
 * How far an upload got, in units of the backend's choosing: an encrypted
 * file is larger than the file itself.
 */
export type Progress = { current: number, total: number, };

/**
 * The service that delivers pushes to this device.
 */
export type PushPlatform = "fcm" | "apns";

/**
 * The account's push on this device: the `push` stream.
 */
export type PushState = { pusher: PusherState,
/**
 * Why the pusher is not set, when it `failed`.
 */
error?: BackendError,
/**
 * When the pusher was last set or failed, in milliseconds since the
 * epoch.
 */
changedAt?: number,
/**
 * When a push for the account last reached this device, in
 * milliseconds since the epoch, in this run of the app.
 */
lastPushAt?: number, };

/**
 * Where the account's pusher stands, for Settings.
 */
export type PusherState = "noToken" | "setting" | "set" | "failed";

export type QrCancelParams = { attempt: string, };

export type QrCheckCodeParams = { attempt: string,
/**
 * The two digits the other device shows.
 */
code: string, };

/**
 * A QR code, module by module. It holds the verification's shared secret:
 * its `Debug` is in `redact.rs`.
 */
export type QrCode = {
/**
 * The number of modules on each side.
 */
width: number,
/**
 * The modules row by row, from the top left: `1` for a dark one and `0`
 * for a light one. The code needs a light margin around it.
 */
modules: string, };

/**
 * A sign-in with a QR code, as one of its two devices sees it.
 */
export type QrLogin = {
/**
 * The attempt it is, as the command that started it named it.
 */
attempt: string, phase: QrLoginPhase, code?: QrCode, checkCode?: string, userCode?: string, approvalUrl?: string, failure?: QrLoginFailure,
/**
 * The failure in words, in English.
 */
message?: string, };

/**
 * Why a sign-in with a QR code failed.
 */
export type QrLoginFailure = "cancelled" | "expired" | "stopped" | "declined" | "wrongCheckCode" | "notACode" | "sameSide" | "unsupported" | "keysMissing" | "network" | "other";

/**
 * How far a sign-in with a QR code has come, on either device.
 */
export type QrLoginPhase = "starting" | "showCode" | "enterCheckCode" | "showCheckCode" | "approve" | "finishing" | "done" | "failed";

/**
 * What a sign-in with a QR code can do at a homeserver that offers it: this
 * device can always scan the code of the other.
 */
export type QrLoginSupport = {
/**
 * Whether this device can show a code too. Some homeservers let only a
 * device that is signed in do so.
 */
show: boolean, };

/**
 * Whose QR code was scanned, in a verification by QR code.
 */
export type QrScanned = "ours" | "theirs";

/**
 * `raw.request`: any client-server API request, for the rare features that
 * do not deserve a command of their own.
 */
export type RawRequestParams = {
/**
 * `GET`, `POST`, `PUT` or `DELETE`.
 */
method: string,
/**
 * The path from `/_matrix/` on, e.g. `/_matrix/client/v3/joined_rooms`.
 */
path: string, query?: Array<[string, string]>, body?: JsonValue, };

export type ReactParams = { roomId: string, focus: Focus,
/**
 * The Show Hidden Events variant of the timeline.
 */
showHidden: boolean, itemId: string, key: string,
/**
 * The shortcode of a custom emoji, sent alongside the key.
 */
shortcode?: string,
/**
 * The user joined a reaction others gave, by its button under the
 * event: it counts for less among the emoji the user uses most.
 */
join?: boolean, };

/**
 * How often a message was reacted to with one key.
 */
export type ReactionCount = {
/**
 * The reaction as sent: an emoji (in Unicode's composed form) or the
 * `mxc://` address of a custom one.
 */
key: string,
/**
 * A custom emoji's shortcode, as its senders most often named it.
 */
shortcode?: string, count: number,
/**
 * When it was last given.
 */
latest: number, };

/**
 * The reactions with one key, and the shortcode a custom emoji (an `mxc://`
 * key) was sent with. Groups come in the order they are shown: the most
 * given first, and equal counts in the order they reached that count.
 */
export type ReactionGroup = { key: string, senders: Array<ReactionSender>, shortcode?: string, };

/**
 * Reactions a message must have: one of `keys` (by anyone, or by
 * `sender`), or any reaction by `sender`.
 */
export type ReactionPredicate = {
/**
 * Reaction keys as `ReactionCount::key` gives them.
 */
keys?: Array<string>, sender?: string, };

export type ReactionSender = { userId: string, ts: number,
/**
 * Still on its way to the server.
 */
pending: boolean, };

/**
 * Notifications of the account to take down: read elsewhere, as a push
 * said, or told without what the event says and found, once it could be
 * read, not to notify. The `readElsewhere` stream. Every new value is
 * news; the value a subscription starts with is `null`.
 */
export type ReadElsewhere = {
/**
 * The room read; absent when the account had nothing unread anywhere,
 * so that every notification of the account goes but those of
 * `unreadRooms`.
 */
roomId?: string,
/**
 * The one event whose notification goes, with its `roomId`: one told
 * without its content (`m.room.encrypted`) that, read now, does not
 * notify.
 */
eventId?: string,
/**
 * With neither `roomId` nor `eventId`: the rooms whose notifications
 * stay, as something they tell of is still unread. A count of zero
 * can come after a message that arrived since was told.
 */
unreadRooms?: Array<string>,
/**
 * Without an `eventId`: the highest `Notification::seq` sent when this
 * was decided. A notification numbered higher was told since and is not
 * part of it, whichever of the two streams comes first: its room's
 * notification stays.
 */
through?: number,
/**
 * Counts up with every value, so that two alike are still two.
 */
seq: number, };

/**
 * One event of a room, with the focus of the timeline it is shown in, which
 * tells a thread's events from the room's.
 */
export type ReadersParams = { roomId: string, eventId: string, focus: Focus, };

export type Receipt = { userId: string, ts?: number, };

/**
 * The emoji the user uses most, learned from what the account sends,
 * most used first.
 */
export type RecentEmoji = {
/**
 * As reactions.
 */
reaction: Array<EmojiUse>,
/**
 * In messages.
 */
message: Array<EmojiUse>, };

export type RecoverParams = {
/**
 * The recovery key, or the passphrase it was made from.
 */
key: string, };

export type RecoveryKey = {
/**
 * Shown to the user once, to keep somewhere safe.
 */
recoveryKey: string,
/**
 * The change of key that brings this key, when it waits to be kept or
 * dropped: `crypto.keepRecoveryKey` and `crypto.dropRecoveryKey` take
 * it, and act on no other change.
 */
change?: string, };

export type RecoveryState = "unknown" | "enabled" | "disabled" | "incomplete";

export type RedactParams = { roomId: string, focus: Focus,
/**
 * The Show Hidden Events variant of the timeline.
 */
showHidden: boolean, itemId: string, reason?: string, };

/**
 * Whether, and how, a homeserver takes new accounts.
 */
export type RegisterFlows = { status: RegistrationStatus,
/**
 * The ways through, each a list of stages, while `open`. A form asks
 * up front for what the stages need, such as a registration token or
 * an email address; `auth.register` asks for the rest.
 */
flows: Array<Array<string>>,
/**
 * What the homeserver says about each stage, by stage, such as the
 * policies of `m.login.terms`.
 */
params: { [key in string]: JsonValue },
/**
 * While `limited`: how long to wait before trying again, if the
 * homeserver said.
 */
retryAfterMs?: number, };

export type RegisterFlowsParams = {
/**
 * The server to register on, as it was given to `auth.discover`.
 */
server: string, };

/**
 * `Debug` leaves the secrets out; see `redact`.
 */
export type RegisterParams = {
/**
 * The server to register on, as it was given to `auth.discover`.
 */
server: string,
/**
 * The localpart of the new MXID.
 */
username: string, password: string,
/**
 * The device's display name.
 */
deviceName?: string, };

/**
 * The result of a registration.
 */
export type Registered = {
/**
 * The new account's MXID: the account's key from here on when
 * `signed_in`.
 */
account: string,
/**
 * Whether the homeserver logged in to the new account, which it may
 * decline to do. Without it, the user logs in next.
 */
signedIn: boolean, deviceId?: string,
/**
 * As for a login: the account was signed in on this device already,
 * and the registration's session was ended.
 */
switched: boolean, };

export type RegistrationStatus = "open" | "disabled" | "limited" | "invalid";

/**
 * `accounts.remove`. An account that is signed in, or was until its
 * session could not be used, is removed only for the reason given, and
 * only when it holds: for `user` and `sessionEnded`, the sign-in the UI
 * shows is the account's; for `abandonedLogin`, the login was begun with
 * the same `attempt` token. Anything else is refused and nothing changes.
 */
export type RemoveParams = { account: string, reason: RemoveReason,
/**
 * The sign-in the UI shows for the account, if it knows one.
 */
signIn?: string,
/**
 * For `abandonedLogin`: the attempt's token.
 */
attempt?: string,
/**
 * The user was told that whether the account's homeserver deleted it
 * is not known, and asked to remove it anyway. Without it the removal
 * of an account whose deletion is not resolved is refused
 * (`deletionUnresolved`).
 */
deletionAcknowledged?: boolean, };

/**
 * Who asks for a removal, and why.
 */
export type RemoveReason = "user" | "sessionEnded" | "abandonedLogin";

/**
 * How a logout or a removal went.
 */
export type Removed = {
/**
 * False when the homeserver could not be told that this device's
 * session ended: it may still be listed among the account's devices.
 * The backend tries again each time it starts.
 */
sessionEnded: boolean,
/**
 * True when the session can never be ended from this device, and is
 * not tried again: its homeserver would be reached in cleartext, which
 * the app refuses. It stays among the account's devices until it is
 * signed out from another session.
 */
neverReached: boolean, };

export type RenameDeviceParams = { deviceId: string, displayName: string, };

export type ReorderParams = {
/**
 * Every account key, in the new order.
 */
accounts: Array<string>, };

/**
 * Asking one other device of the account to verify with this one.
 */
export type RequestDeviceVerificationParams = { deviceId: string,
/**
 * Whether the UI can scan a QR code with a camera.
 */
canScan: boolean,
/**
 * See `RequestVerificationParams::replaces`.
 */
replaces?: string, };

/**
 * Asking another user to verify the account with theirs.
 */
export type RequestUserVerificationParams = { userId: string,
/**
 * Whether the UI can scan a QR code with a camera.
 */
canScan: boolean,
/**
 * See `RequestVerificationParams::replaces`.
 */
replaces?: string, };

/**
 * Asking the account's other devices to verify this one.
 */
export type RequestVerificationParams = {
/**
 * Whether the UI can scan a QR code with a camera.
 */
canScan: boolean,
/**
 * The verification the UI shows, which the new request replaces: it is
 * canceled if it is still under way, and no other is. Fails
 * `not_found`, asking nothing, when another one is under way.
 */
replaces?: string, };

export type ResetIdentityParams = {
/**
 * A passphrase for the new recovery, as `crypto.enableRecovery` takes it.
 */
passphrase?: string,
/**
 * For the reset the damaged-identity notice offers: done only while
 * the homeserver still serves an identity that does not validate, as
 * asked again before anything is replaced (`Session::identity_damaged`);
 * refused `conflict` otherwise.
 */
onlyIfDamaged: boolean,
/**
 * The account's first identity, set up by the user: refused if the
 * homeserver serves an identity of the account.
 */
firstSetup?: boolean, };

export type ResetIndexParams = {
/**
 * Whether the rooms picked keep their pick, so that their history is
 * fetched again.
 */
keepPicks: boolean, };

/**
 * `Debug` leaves the secrets out; see `redact`.
 */
export type ResetPasswordParams = {
/**
 * The account's server, as it was given to `auth.discover`.
 */
server: string,
/**
 * An address the account has, where the homeserver mails its link.
 */
email: string, newPassword: string, };

/**
 * Where an identity reset stands, as the homeserver's answers show it.
 * Never decided by one answer that serves the replaced identity: a
 * homeserver may serve that one for a while after it took the new one.
 */
export type ResetProgress = "checking" | "finishRecovery" | "changedElsewhere" | "refused" | "unconfirmed";

export type RestoreProgress = {
/**
 * Room keys of the backup handled so far.
 */
done: number,
/**
 * Room keys the backup holds; 0 while they are being fetched.
 */
total: number, };

/**
 * What `crypto.restoreBackup` did, counted in room keys.
 */
export type RestoredBackup = {
/**
 * The room keys the backup holds.
 */
total: number,
/**
 * Those this device lacked, or held in a worse form, and took in.
 */
imported: number,
/**
 * Those this device held already.
 */
skipped: number,
/**
 * Those that could not be read.
 */
failed: number, };

export type ResumeLogin = { slot: string, signIn?: string, };

/**
 * A sign-in the backend removed (`AppState::retired`).
 */
export type RetiredSignIn = {
/**
 * The account key it was listed under (its MXID).
 */
account: string,
/**
 * None for a session from before sign-ins had IDs.
 */
signIn?: string, };

/**
 * A ring, as answering or declining it names it: what `incomingCalls`
 * gave for it.
 */
export type RingRef = { roomId: string, caller: string, callerDevice: string, generation: number, notification: string, };

/**
 * Who is in a room's call, from the members' call membership state.
 */
export type RoomCall = {
/**
 * The users in the call, each once, the one who joined first first.
 */
participants: Array<string>,
/**
 * How many devices are in the call: a user may be in it twice.
 */
devices: number,
/**
 * Whether this device of the account is in the call.
 */
mine: boolean,
/**
 * What the members say the call is for, when those who say agree.
 */
intent?: CallIntent,
/**
 * Each device in the call, the one that joined first first: a user in
 * it from two devices is two members.
 */
members: Array<CallMember>, };

/**
 * The `room` stream: what an open room needs beyond its summary.
 */
export type RoomDetails = { summary: RoomSummary, altAliases: Array<string>, version?: string, creators: Array<string>, predecessor?: string,
/**
 * The last event of the predecessor, where its creation event names one.
 */
predecessorEventId?: string, historyVisibility?: string, guestAccess?: string,
/**
 * The content of `m.room.power_levels` as the room has it, also an empty
 * one. Absent where the room has no such event, or, with
 * `powerLevelsUnread`, where it is not known whether it has one.
 */
powerLevels?: JsonValue,
/**
 * The room's state has not arrived, or could not be read.
 */
powerLevelsUnread?: boolean,
/**
 * The account's own power level, with the specification's defaults;
 * absent for a room creator with unlimited power.
 */
ownPowerLevel?: number, pinnedEventIds: Array<string>, fullyReadEventId?: string,
/**
 * The receipt stands in until the fully-read marker can be placed.
 */
fullyReadPending?: boolean, membersLoaded: boolean, };

export type RoomIdResult = { roomId: string, };

export type RoomParams = { roomId: string, };

/**
 * A room's own choice.
 */
export type RoomPrefetch = "default" | "always" | "never";

/**
 * One state event of a room. The `roomState` stream carries every event of
 * one type and is keyed by `stateKey`.
 */
export type RoomStateEvent = { stateKey: string,
/**
 * Absent for the stripped state of a room the account is invited to.
 */
eventId?: string, sender: string, ts?: number, content: JsonValue, };

export type RoomStateParams = { roomId: string,
/**
 * The event type.
 */
type: string, };

export type RoomStates = { roomId: string,
/**
 * Every event of the type, as the homeserver sends them.
 */
events: Array<JsonValue>, };

/**
 * One room as the room list shows it. The `rooms` stream is keyed by
 * `roomId` and carries every room the account has not left, invites
 * included. The UI filters, sorts and groups its replica itself.
 */
export type RoomSummary = { roomId: string,
/**
 * The computed display name.
 */
name: string, avatarUrl?: string, topic?: string, canonicalAlias?: string, membership: Membership,
/**
 * Listed in the account's `m.direct`.
 */
isDirect: boolean,
/**
 * The users this room is a direct chat with.
 */
directTargets: Array<string>,
/**
 * For a direct chat, the other person: the member who has been joined
 * longest, else the one who has been a member longest.
 */
dmPartner?: string, isSpace: boolean,
/**
 * The `type` of the create event, for room types other than spaces.
 */
roomType?: string,
/**
 * Who invited the account, for invites.
 */
inviter?: UserRef,
/**
 * The reason the inviter gave, for invites.
 */
inviteReason?: string, heroes: Array<UserRef>, joinedCount: number, invitedCount: number, encrypted: boolean,
/**
 * Whether the room's encryption is known. While it is not, `encrypted`
 * is false, but the room may well be encrypted.
 */
encryptionKnown: boolean, tombstoned: boolean,
/**
 * The room that replaces this one, when it has been upgraded.
 */
successor?: string, joinRule?: string,
/**
 * When the room last had activity, in milliseconds since the epoch.
 */
recencyTs?: number,
/**
 * The latest event worth previewing, local echoes included.
 */
latest?: EventSummary, unread: Unread,
/**
 * The mode the user set for this room; absent means the default applies.
 */
notificationMode?: NotificationMode, hasActiveCall: boolean,
/**
 * The room's call, while one is running.
 */
call?: RoomCall, favorite: boolean, lowPriority: boolean, };

/**
 * One thread of a room. The `threads` stream is keyed by `rootId` and
 * carries the threads of the homeserver's list that were active last, more of
 * them with every `threads.more`, and every thread the room's events show,
 * each with a reply that is not removed. The UI sorts them.
 */
export type RoomThread = { rootId: string,
/**
 * The message the thread starts at, as its latest edit reads; absent
 * while it cannot be loaded.
 */
root?: EventSummary,
/**
 * The latest reply that is not removed, as its latest edit reads.
 */
latest: EventSummary,
/**
 * When the thread last had a reply.
 */
ts: number,
/**
 * What is unread in the thread.
 */
unread: ThreadUnread, };

/**
 * The users typing in one room, without the account itself.
 */
export type RoomTyping = { roomId: string, userIds: Array<string>, };

export type RoomUnreadRule = { roomId: string, level?: MessageLevel,
/**
 * One level for every kind of message that names the user in this
 * room, when it sets one.
 */
special?: SpecialLevel,
/**
 * `@room`, written out or in `m.mentions`, does not make a message
 * special here.
 */
suppressAtRoom: boolean,
/**
 * The room shows nothing unread and notifies about nothing.
 */
muted: boolean, };

/**
 * Which events a timeline shows a row for, by the user's settings.
 */
export type RowRule = {
/**
 * Events normally left out are shown too.
 */
showHidden: boolean,
/**
 * Joins, leaves, invites, kicks and bans are left out.
 */
hideMembership: boolean,
/**
 * Display name and avatar changes are left out.
 */
hideProfile: boolean, };

/**
 * The RTC transports a call of the account can use: the homeserver's
 * (MSC4143), or those its `.well-known` names when the homeserver has none
 * that works.
 */
export type RtcTransports = {
/**
 * The transports, as the homeserver or `.well-known` wrote them, with
 * malformed LiveKit entries left out.
 */
transports: Array<JsonValue>,
/**
 * Whether one of them is a LiveKit transport Element Call can use.
 */
livekit: boolean, };

/**
 * The QR code the other side shows, as the camera read it. It holds the
 * verification's shared secret: its `Debug` is in `redact.rs`.
 */
export type ScanVerificationParams = { flowId: string,
/**
 * The code's content, byte by byte.
 */
data: Array<number>, };

/**
 * What a search looks for. Every condition given must hold.
 */
export type SearchFilter = {
/**
 * The rooms to search. None means no results.
 */
rooms: Array<string>,
/**
 * The words to find, as the user typed them. Every word must be in the
 * message, as a whole word, in any case and with or without accents;
 * in a script written without spaces (Chinese, Japanese, Thai...) as a
 * run of characters anywhere in the text. Empty: any message that
 * meets the other conditions.
 */
terms: string,
/**
 * Sent by one of these users.
 */
senders?: Array<string>,
/**
 * Omit messages from these users before applying the limit or counting.
 */
excludedSenders?: Array<string>,
/**
 * Mentions this account.
 */
mentionsMe?: boolean,
/**
 * Mentions the whole room (`@room`).
 */
mentionsRoom?: boolean,
/**
 * Mentions one of these users, by its `m.mentions`.
 */
mentioned?: Array<string>,
/**
 * Links to one of these domains (host names, lowercase).
 */
domains?: Array<string>,
/**
 * Is or has one of these.
 */
has?: Array<HasKind>,
/**
 * Was reacted to as one of these says; any one of them will do.
 */
reactions?: Array<ReactionPredicate>,
/**
 * Sent at or after this time, in milliseconds since the epoch.
 */
after?: number,
/**
 * Sent at or before this time.
 */
before?: number, };

/**
 * A message found.
 */
export type SearchHit = {
/**
 * The message as an event: `event_id`, `room_id`, `sender`,
 * `origin_server_ts`, `type` and `content`. The content is the
 * message's latest edit where it was edited, with the original's
 * relations (reply, thread).
 */
event: JsonValue,
/**
 * The ID of the latest edit, where it was edited.
 */
editedBy?: string,
/**
 * The reactions to it most given, three at most, and every one the
 * search asked for.
 */
reactions: Array<ReactionCount>,
/**
 * Present on a diagnostic read of one result.
 */
debug?: SearchMatchDebug, };

export type SearchMatchDebug = { rowId: number, searchText: string,
/**
 * The normalized text supplied to the contentless FTS index.
 */
ftsSearchText: string, ftsQuery: string | null,
/**
 * Whether this row matches the supplied filters in the index now.
 */
matched: boolean, };

/**
 * The order of the results.
 */
export type SearchOrder = "newest" | "oldest" | "rank";

/**
 * A page of results.
 */
export type SearchPage = { results: Array<SearchHit>,
/**
 * The cursor of the next page; absent on the last.
 */
next?: string, stamp: SearchStamp, };

export type SearchParams = { order: SearchOrder,
/**
 * How many results, 100 at most.
 */
limit: number,
/**
 * Where to go on from: the `next` of the page before.
 */
cursor?: string,
/**
 * The rooms to search. None means no results.
 */
rooms: Array<string>,
/**
 * The words to find, as the user typed them. Every word must be in the
 * message, as a whole word, in any case and with or without accents;
 * in a script written without spaces (Chinese, Japanese, Thai...) as a
 * run of characters anywhere in the text. Empty: any message that
 * meets the other conditions.
 */
terms: string,
/**
 * Sent by one of these users.
 */
senders?: Array<string>,
/**
 * Omit messages from these users before applying the limit or counting.
 */
excludedSenders?: Array<string>,
/**
 * Mentions this account.
 */
mentionsMe?: boolean,
/**
 * Mentions the whole room (`@room`).
 */
mentionsRoom?: boolean,
/**
 * Mentions one of these users, by its `m.mentions`.
 */
mentioned?: Array<string>,
/**
 * Links to one of these domains (host names, lowercase).
 */
domains?: Array<string>,
/**
 * Is or has one of these.
 */
has?: Array<HasKind>,
/**
 * Was reacted to as one of these says; any one of them will do.
 */
reactions?: Array<ReactionPredicate>,
/**
 * Sent at or after this time, in milliseconds since the epoch.
 */
after?: number,
/**
 * Sent at or before this time.
 */
before?: number, };

/**
 * What a read of the index answered under. The page shows a reply, and
 * keeps showing what it read (results, cards, a menu), only while the
 * index's state (`IndexState::stamp`) has the same session and no newer
 * revision: the revision moves whenever what may be shown narrows (a
 * redaction known and not yet applied, a room left or forgotten, a
 * deletion). A withheld room released again does not move it: what was
 * read before is still true, and the state's `withheld` count says it.
 */
export type SearchStamp = { revision: number,
/**
 * The account's run on this device.
 */
session: string, };

/**
 * How many indexed messages a search would find.
 */
export type SearchTotal = { count: number, stamp: SearchStamp, };

/**
 * An attachment, queued like a message: it is in the timeline at once, and
 * uploads and sends in the background, also after a restart.
 */
export type SendAttachmentParams = { roomId: string, focus: Focus,
/**
 * The Show Hidden Events variant of the timeline.
 */
showHidden: boolean,
/**
 * The file, as the host took it in. It is sent as it is; in an
 * encrypted room the backend encrypts it.
 */
file: FileRef,
/**
 * The file's name, and the event's `filename`.
 */
filename: string,
/**
 * The file's media type, which also decides the kind of message
 * (`m.image`, `m.video`, `m.audio` or `m.file`).
 */
mimeType: string,
/**
 * What else the event says: `info` (sizes, blurhash, duration...), a
 * caption as `body` (with `format` and `formatted_body`), `m.mentions`,
 * a relation, custom fields. The backend adds the file's address, its
 * media type and the thumbnail's address and size; it never overwrites
 * what it adds.
 */
content: JsonValue, thumbnail?: AttachmentThumbnail,
/**
 * The event this one replies to. The backend adds the relation.
 */
replyTo?: string,
/**
 * The transaction ID to queue it under, chosen by the caller so that it
 * can hand the same message over again after a restart: a second call
 * with an ID that is still queued queues nothing and answers the same.
 */
txnId?: string,
/**
 * Uploads the file now instead of keeping it on this device until it
 * is uploaded, for a file the device cannot keep. Names the upload as
 * `media.upload`'s `progress` does: the connection hears how far it got
 * through `uploadProgress` events, and `media.cancelUpload` stops it.
 * The answer comes once the file is uploaded and the event is queued; a
 * restart before then loses the file.
 */
direct?: string, };

/**
 * A raw event whose composer waits for the homeserver.
 */
export type SendConfirmedParams = { roomId: string, eventType: string, content: JsonValue, };

/**
 * Why Dirac gave up on a message, or what it needs the user for.
 */
export type SendFailure = { "t": "tooLarge" } | { "t": "forbidden" } | { "t": "signedOut" } | { "t": "encryptionRefused" } | { "t": "reattach" } | { "t": "fileMissing" } | { "t": "identityReplaced", userIds: Array<string>, } | { "t": "tooOld" } | { "t": "refused", code: number, } | { "t": "other" };

export type SendParams = { roomId: string, focus: Focus,
/**
 * The Show Hidden Events variant of the timeline.
 */
showHidden: boolean,
/**
 * The event content, sent as it is.
 */
content: JsonValue,
/**
 * `m.room.message` when absent.
 */
eventType?: string,
/**
 * The event this one replies to. The backend adds the relation.
 */
replyTo?: string,
/**
 * The transaction ID to queue it under, chosen by the caller so that it
 * can hand the same message over again after a restart: a second call
 * with an ID that is still queued queues nothing and answers the same.
 */
txnId?: string, };

/**
 * Where the sending of a local echo stands. Every local echo is in exactly
 * one of these at any moment. `Pending`, `Waiting` and `Retrying` are all
 * "Dirac sends it by itself", and each says since when; only `Failed` asks
 * something of the user.
 */
export type SendState = { "t": "pending",
/**
 * When the user sent it, in milliseconds since the epoch.
 */
since: number, progress?: Progress, } | { "t": "waiting",
/**
 * When the user sent it, in milliseconds since the epoch.
 */
since: number, reason: SendWaitReason,
/**
 * When it is tried again at the latest, in milliseconds since the
 * epoch. Absent when that depends on something else than the time.
 */
until?: number,
/**
 * Whether it waits for the homeserver to answer sync, which tells
 * whether the room turned encryption on while this device was
 * offline, rather than for a pause between tries. It is tried at
 * `until` anyway.
 */
forHomeserver: boolean, } | { "t": "retrying",
/**
 * When the user sent it, in milliseconds since the epoch.
 */
since: number, reason: SendWaitReason, } | { "t": "failed", reason: SendFailure,
/**
 * What the homeserver or the device said.
 */
error: string, } | { "t": "sent" };

/**
 * Why a message is not sent yet, while Dirac goes on by itself.
 */
export type SendWaitReason = { "t": "refused" } | { "t": "noAnswer" } | { "t": "noConnection" } | { "t": "status", code: number, } | { "t": "storage" } | { "t": "encryptionCheck" } | { "t": "encryption" } | { "t": "earlier" } | { "t": "unknown" };

export type Sent = {
/**
 * The transaction ID of the local echo.
 */
txnId: string,
/**
 * The room's queue had this message under the transaction ID the caller
 * chose already (one handed over again after a restart): nothing was
 * uploaded or queued again.
 */
already: boolean, };

/**
 * What a homeserver offers, gathered before login.
 */
export type ServerInfo = {
/**
 * The client-server API base URL after discovery.
 */
baseUrl: string, versions: Array<string>,
/**
 * Whether the server offers simplified sliding sync, which the backend
 * requires.
 */
slidingSync: boolean, passwordLogin: boolean, sso?: SsoInfo,
/**
 * Whether the server delegates authentication to an OAuth 2.0 server.
 */
oauth: boolean,
/**
 * Set where a device that is signed in can sign this one in with a QR
 * code (`auth.loginQr`).
 */
qrLogin?: QrLoginSupport, };

export type ServerUnread = {
/**
 * Absent until the homeserver gives the count: a homeserver that gives
 * none (Synapse over sliding sync) never counted anything, which is
 * not the same as counting nothing.
 */
notifications?: number, highlights?: number, };

export type Session = { userId: string, deviceId: string,
/**
 * The homeserver's base URL.
 */
homeserver: string, sync: SyncState,
/**
 * Why the homeserver cannot be reached, while `sync` is `offline` and
 * the reason is one the user can act on: its certificate was refused
 * (`certificate`), or it would be reached in cleartext (`insecure`).
 */
unreachable?: BackendError,
/**
 * True while `sync` is `running` although the homeserver has answered
 * no sync for a minute: it is busy, refuses requests, or is down behind
 * a proxy that answers for it. The app is connected, and the backend
 * keeps asking.
 */
refused: boolean,
/**
 * False until the first sync response has been applied. A room list
 * rendered before that is a cached one, or empty on a first login.
 */
roomListLoaded: boolean,
/**
 * How many rooms the server says the account has, once known.
 */
roomCount?: number, recovery: RecoveryState,
/**
 * Whether this device is verified, once known: signed by the account's
 * identity, and that identity is one this device verified. A
 * replacement identity that signs this device does not verify it.
 */
verified?: boolean,
/**
 * The latest lookup of this device's verification failed.
 */
verificationError: boolean,
/**
 * `verified` and `verification_error` are the last read of this
 * sign-in, or none yet, and are being read again. They are shown, but
 * nothing that acts on this device's verification may act on them
 * until this clears.
 */
verificationChecking: boolean,
/**
 * Where an identity reset this device started stands, from before its
 * keys go out until the user kept its new recovery key; none otherwise.
 */
resetProgress?: ResetProgress,
/**
 * Which reset `resetProgress` is about, for `crypto.cancelReset` to
 * name: a window that shows an older one cancels nothing.
 */
resetId?: number,
/**
 * True when an identity this device did not make replaced the one it
 * had in use, as when the identity was reset on another device: this
 * device has to be verified again.
 */
identityReplaced: boolean,
/**
 * True when the homeserver serves this account's cross-signing keys
 * and they do not validate, so that this device took no identity in:
 * neither the recovery key nor another device can verify it, only a
 * reset can. A homeserver that failed to answer leaves it as it was.
 */
identityDamaged: boolean,
/**
 * True when the homeserver confirmed the account has no identity.
 * The user can set it up (`crypto.resetIdentity` with `firstSetup`).
 */
identityMissing: boolean,
/**
 * The last reactions, deletions and votes this run gave up on, oldest
 * first: each was taken out of the queue, and the user is told once.
 */
dropped?: Array<DroppedSend>, };

/**
 * A removed account whose session the homeserver was not told had ended,
 * from a removal the app finished at its start (one that stopped part way
 * before), for the UI to tell the user once.
 */
export type SessionLeft = { userId?: string,
/**
 * As [`Removed::never_reached`].
 */
neverReached: boolean,
/**
 * The account was one its homeserver answered that it deleted; what
 * this device stored for it is gone now.
 */
deleted: boolean, };

export type SetAccountDataParams = { type: string, content: JsonValue, roomId?: string, };

export type SetAvatarParams = {
/**
 * The `mxc://` address of an uploaded picture. Without it the avatar
 * is removed.
 */
url?: string, };

/**
 * Blocks or allows mentions from one user for the account.
 */
export type SetBlockedMentionParams = { userId: string, blocked: boolean, };

export type SetDisplayNameParams = {
/**
 * An empty name removes the display name.
 */
displayName: string, };

export type SetIndexingParams = {
/**
 * Off stops all indexing on this device and keeps what is indexed.
 */
enabled: boolean,
/**
 * Only when no choice was made for this account yet: the app's stored
 * choice, which the UI hands to every account. An account indexes
 * nothing until a choice is made.
 */
onlyIfUnset: boolean, };

export type SetLabelParams = { account: string, label?: string, };

export type SetPinnedParams = { roomId: string, eventId: string, pinned: boolean, };

/**
 * This device's push token, for `push.setToken`. It is the same for every
 * account on the device: each account keeps a pusher of its own with it.
 */
export type SetPushTokenParams = { platform: PushPlatform,
/**
 * The application ID the pushers name (the pusher's `app_id`): the
 * app's own ID, which differs between the app and its test builds.
 */
appId: string,
/**
 * The token the platform gave this install (the pusher's `pushkey`);
 * `null` when there is none, or none any more: every account's pusher
 * is deleted.
 */
token: string | null,
/**
 * The gateway's notify URL, for a test build that pushes through a
 * gateway of its own; Dirac's gateway when absent.
 */
gateway?: string,
/**
 * Apple's push service: the token is of its sandbox, which an app
 * signed for development has, and not of the one for everyone.
 */
sandbox?: boolean,
/**
 * Apple's push service, which shows a push before the app hears of it:
 * notifications make no sound on this device.
 */
silent?: boolean,
/**
 * The accounts (their Matrix IDs) that have no pusher, as they stay
 * quiet on this device. On Android they keep theirs: the app itself
 * decides there what shows.
 */
quiet?: Array<string>, };

export type SetRoomPrefetchParams = { roomId: string, choice: RoomPrefetch, };

export type SetSettingsParams = { changes: Array<SettingChange>,
/**
 * As `OfferSettingsParams::later`: they hold here at once.
 */
later?: boolean, };

export type SetStateParams = { roomId: string, type: string, stateKey: string, content: JsonValue, };

/**
 * A change by the user.
 */
export type SettingChange = {
/**
 * A `SettingKey`, or an item of a list: `keyword:` and the word,
 * `exploreServer:` and the server.
 */
key: string,
/**
 * Null for the default, and for an item that is removed.
 */
value: JsonValue,
/**
 * How long ago it was made, in milliseconds: a time would mix two
 * clocks where the UI and the backend run on different machines.
 */
age?: number, };

/**
 * A setting kept in the account. A name never changes its meaning:
 * what means something else gets a name of its own.
 */
export type SettingKey = "theme" | "monochrome" | "markdown" | "mentionNames" | "messageLayout" | "messageSpacing" | "pictureNameColors" | "showMembership" | "showProfileChanges" | "linkPreviews" | "pictureRows" | "pictureThumbnails" | "pictureShrink" | "pictureHoverFit" | "compress" | "compress.quality" | "compress.askHuge" | "compress.lossy" | "compress.lossless" | "compress.transparent" | "compress.animated" | "callOwnTile" | "callReactions" | "callWaitTimes" | "callSounds" | "callBlur" | "askBeforeLinks" | "clock24" | "dateFormat" | "showDeleted" | "levels.dm" | "levels.encryptedDm" | "levels.room" | "levels.encryptedRoom" | "levels.userMention" | "levels.displayName" | "levels.username" | "levels.roomMention" | "levels.atRoom" | "levels.keyword" | "whoIsOnline" | "activity" | "encryptedPreviews" | "keywordMatch";

export type SettingsChoice = "together" | "apart" | "overwrite" | "noted";

/**
 * Whether the account has something of a part.
 */
export type SettingsKept = "unknown" | "nothing" | "something";

/**
 * Why a private part, or an event of a newer Dirac, cannot be used here.
 */
export type SettingsLock = "unverified" | "waitingForKeys" | "noIdentity" | "otherIdentity" | "damaged" | "newerDirac" | "tooLarge";

export type SettingsNote = "carefulAfterReset" | "nothingFound" | "startedOver";

/**
 * One part of the settings an account keeps.
 */
export type SettingsOf = {
/**
 * The values by name, without the items of lists
 * (`AccountSettings::keywords`, `explore_servers`) and without names
 * this version does not know. A name that is missing has its default, or
 * its careful side while `careful` is set. For the account's own parts
 * the values in force on this device; for the user's parts the
 * account's.
 */
values: { [key in string]: JsonValue }, kept: SettingsKept,
/**
 * Whether that is what the account has now: this run's first sync is in,
 * and what it brought can be read. Until then an offer of the user's
 * part is answered `waits`.
 */
settled: boolean,
/**
 * `together`, but where another device gave the account its settings in
 * the same moment as this one: the device's own are in force then until
 * the user has chosen, and it is `starting` until that can be asked.
 * What a page keeps to itself is not known here.
 */
state: SettingsState,
/**
 * The names in which this device differs from the account, while
 * `state` is `undecided` or `apart`. An item of a list counts with what
 * its name starts with.
 */
differs: Array<string>,
/**
 * A private setting whose value is not in `values` is on its careful
 * side: this device does not know yet what the user chose, or cannot
 * read it.
 */
careful: boolean,
/**
 * Why this part cannot be read or written now.
 */
locked?: SettingsLock,
/**
 * Something changed here that the homeserver does not have yet.
 */
waiting: boolean,
/**
 * Why what is waiting was not taken.
 */
problem?: SettingsProblem,
/**
 * Something to tell the user once (`settings.choose` with `noted` ends
 * it).
 */
note?: SettingsNote, };

export type SettingsOffered = { outcome: OfferOutcome,
/**
 * The names that differ, when they do.
 */
differs: Array<string>, };

/**
 * The four parts an account's settings have. The two of the user are
 * followed from one account; the two of the account are its own.
 */
export type SettingsPart = "you" | "youPrivate" | "account" | "accountPrivate";

/**
 * Why the homeserver does not have a change.
 */
export type SettingsProblem = "refused" | "tooLarge";

/**
 * What this device goes by.
 */
export type SettingsState = "starting" | "together" | "undecided";

export type Shield = "none" | "unverified" | "unsigned" | "insecure" | "sentInClear";

export type SpaceChild = { roomId: string, via: Array<string>,
/**
 * The `order` the space gives the child, for sorting.
 */
order?: string, suggested: boolean,
/**
 * When the child was added, in milliseconds since the epoch.
 */
ts: number, };

/**
 * A joined space and the rooms it lists. The `spaces` stream is keyed by
 * `roomId`. The UI derives the tree, parents and orphans from these.
 */
export type SpaceNode = { roomId: string,
/**
 * Every child the space lists with at least one server to reach it
 * through, joined or not.
 */
children: Array<SpaceChild>, };

/**
 * What a message that names the user does. Every level but `disable`
 * counts it and makes it a ping.
 */
export type SpecialLevel = "disable" | "showPing" | "notifySilent" | "notifyLoud";

/**
 * The level of each kind of message that names the user.
 */
export type SpecialLevels = { userMention: SpecialLevel, displayName: SpecialLevel, username: SpecialLevel, roomMention: SpecialLevel, atRoom: SpecialLevel, keyword: SpecialLevel, };

/**
 * Why the user goes through single sign-on.
 */
export type SsoAction = "login" | "register";

export type SsoInfo = { providers: Array<SsoProvider>, };

export type SsoProvider = { id: string, name: string, icon?: string, brand?: string, };

export type SsoUrl = { url: string, };

export type SsoUrlParams = {
/**
 * The server to log in to, as it was given to `auth.discover`.
 */
server: string,
/**
 * Where the homeserver sends the browser back to, with a `loginToken`.
 */
redirectUrl: string, idpId?: string,
/**
 * What the user came for, which the homeserver may show; logging in
 * when absent.
 */
action?: SsoAction, };

/**
 * What `crypto.stagedRecoveryKey` returns.
 */
export type StagedRecoveryKey = { key?: RecoveryKey, };

/**
 * Messages of the homeserver's record of notifications, to be told which
 * of them may still be unread.
 */
export type StillUnreadParams = { messages: Array<NotifiedMessage>, };

export type StopMentionsParams = { scan: string, };

/**
 * `storage.use`: how much room the accounts' stores take. What a host
 * cannot tell is left out, never 0: a browser keeps no sizes of its own.
 */
export type StorageUse = {
/**
 * The accounts whose sizes the host knows.
 */
accounts: Array<AccountUse>, };

/**
 * What a suggestion lists. People come from the index and, for the rooms
 * it does not keep, from their latest messages stored on this device.
 */
export type SuggestKind = "senders" | "mentioned" | "reactionSenders" | "domains";

export type SuggestParams = { kind: SuggestKind, rooms: Array<string>,
/**
 * Part of what to suggest, in any case; of people, part of their name
 * or ID, those where one begins with it first.
 */
query: string,
/**
 * 200 at most.
 */
limit: number,
/**
 * For the kinds that list people: how long the answer may wait for what
 * is not in memory yet, in milliseconds. What is known by then is the
 * answer (`Suggestions::partial`). Without it the answer is complete.
 */
patienceMs?: number,
/**
 * Asked before anyone sees the answer: nothing more is read behind it.
 */
ahead?: boolean, };

/**
 * Values a search filter can take.
 */
export type Suggestions = { items: Array<string>,
/**
 * For the kinds that list people: who each of `items` is, in the same
 * order, by the name and picture stored on this device for the room
 * they were last active in. Whoever is not known has only an ID.
 */
people?: Array<UserRef>,
/**
 * Only what was read in the time asked for (`patience_ms`): more is
 * being read, and there once this is asked again. The UI adds this to
 * what it shows and takes nothing away for it.
 */
partial?: boolean, stamp: SearchStamp, };

/**
 * A time nothing came from the homeserver although the sync ran, or the
 * sync was off: only values from fixed lists, for a report of a fault.
 */
export type SyncStall = {
/**
 * When it began: milliseconds since 1970, UTC.
 */
at: number,
/**
 * How long it lasted, in milliseconds. Without it, it goes on, or went
 * on when the app ended.
 */
lasted?: number, sync: SyncStallSync, doing: SyncStallDoing,
/**
 * How many requests failed meanwhile.
 */
failed: number,
/**
 * How the last of them failed.
 */
failure?: SyncStallFailure,
/**
 * The HTTP status it failed with.
 */
status?: number, };

export type SyncStallDoing = "waiting" | "handling" | "off";

export type SyncStallFailure = "noAnswer" | "connection" | "status" | "other";

/**
 * Which of an account's syncs stalled.
 */
export type SyncStallSync = "rooms" | "encryption" | "both";

export type SyncState = "idle" | "running" | "offline";

export type ThreadSummary = { count: number, latest: Embedded, };

/**
 * What is unread in a thread: the room's unread messages that are replies
 * in it, as the room's own count holds them, so that the threads of a room
 * never show more than the room. Nothing in a muted room.
 */
export type ThreadUnread = {
/**
 * Replies after the account's receipts, whatever the rules say: what
 * the thread's row counts.
 */
messages: number,
/**
 * Its share of the room's `Unread::notifications`.
 */
notifications: number,
/**
 * Its share of the room's `Unread::mentions`.
 */
mentions: number, };

export type ThreadsListed = {
/**
 * The stream has every thread of the room.
 */
reachedEnd: boolean, };

export type TimelineItem = { "kind": "virtual", id: string, v: VirtualItem, } | { "kind": "event" } & EventItem;

export type TimelineParams = { roomId: string, focus: Focus,
/**
 * Also include events a room normally hides, such as custom types.
 */
showHidden: boolean, };

export type TypingParams = { roomId: string, typing: boolean, };

/**
 * One step through the homeserver's questions. `Debug` leaves the secrets
 * out; see `redact`.
 */
export type UiaAnswer = { "stage": "m.login.password", password: string, } | { "stage": "m.login.registration_token", token: string, } | { "stage": "m.login.recaptcha", response: string, } | { "stage": "m.login.terms" } | { "stage": "m.login.dummy" } | { "stage": "m.login.email.identity", sendTo?: string, } | { "stage": "fallback" };

export type UiaAsk = {
/**
 * The ways through, each a list of stages to complete in order. Any one
 * flow will do.
 */
flows: Array<Array<string>>,
/**
 * The stages the user has completed so far.
 */
completed: Array<string>,
/**
 * What the homeserver says about each stage, by stage: the public key
 * of `m.login.recaptcha`, the policies of `m.login.terms`.
 */
params: { [key in string]: JsonValue },
/**
 * Why the homeserver did not accept the last answer, or why sending
 * the email for `m.login.email.identity` failed.
 */
error?: UiaError,
/**
 * The page on the homeserver where the user can complete each stage
 * themselves, by stage: the way through for single sign-on and for any
 * stage the UI cannot do itself. Answer `fallback` once it is done.
 * Empty when the homeserver gave no session to name on such a page.
 */
fallback: { [key in string]: string },
/**
 * Where the link of `m.login.email.identity` went, once it was sent.
 */
emailSentTo?: string,
/**
 * The homeserver's name for this round of questions, if it gave one.
 * With `completed`, it tells a question asked again from a new one.
 */
session?: string, };

export type UiaError = { errcode: string, message: string,
/**
 * How long the homeserver asks to wait before the next attempt, when it
 * said so: it limits how often it sends its email.
 */
retryAfterMs?: number, };

/**
 * What is unread in a room. The backend counts from the events it holds,
 * thread replies included, and applies this device's rules
 * (`notifications.setRules`) on top.
 */
export type Unread = {
/**
 * Messages after the account's read receipt, whatever the rules say:
 * whether there is anything to mark as read.
 */
messages: number,
/**
 * What the room's count shows: every message that notifies in a room
 * whose messages are counted, only the pings otherwise; at least one in
 * a counted room the user marked as unread. Zero in a muted room.
 */
notifications: number,
/**
 * Pings: mentions and keywords, and every message that notifies in a
 * direct chat or in a room set to notify with a sound. Zero in a muted
 * room.
 */
mentions: number,
/**
 * The rules mute the room: it shows nothing unread.
 */
muted: boolean,
/**
 * The room is set to ignore its messages and nothing in it pings: what
 * is unread shows in the room's own row only, not in its spaces, the
 * tabs, collapsed sections or the tab icon.
 */
local: boolean,
/**
 * As the homeserver counted them. Blind to encrypted content, and
 * blind to whether this device counts a message.
 */
server: ServerUnread,
/**
 * The user marked the room as unread.
 */
markedUnread: boolean,
/**
 * The room shows as unread (v1.9.3's predicate): something counted,
 * something unread by the rules, or the newest message of the room's
 * own timeline unread. False in a muted room.
 */
dot: boolean,
/**
 * `dot` without the manual unread mark: the room holds something
 * unread. What the Inbox's Mark as Read goes by.
 */
activity: boolean,
/**
 * Changes whenever the messages this device counts as unread in the
 * room change, or how they read: a list of them is fetched again then.
 */
listed: number,
/**
 * What this says is not this run's count of the room yet: it is the
 * room's record from the last run, or what the SDK counted before the
 * room was counted. It shows, but nothing reads the room on its say
 * (a room opened marks itself read only once this is false).
 */
provisional: boolean,
/**
 * The room is not counted yet: for a moment at a start, until its record
 * from the last run is read or, where the first sync came before that or
 * there is none, until this run counts it. The rest of this is empty
 * then, or a guess, and no answer: a page that shows a count of the room
 * already goes on with it.
 */
uncounted?: boolean,
/**
 * The highest `seq` of the room's notifications (`Notification::seq`)
 * that this state takes in: read here, every one of them is read.
 */
told?: number, };

/**
 * This device's notification settings: what an event does, by what it is
 * and where it was sent. The UI hands them over; the backend matches events
 * against them for the counts in the `rooms` and `accounts` streams, for the
 * `notifications` stream and for what the timeline marks, and keeps the last
 * ones it was given for the next start.
 */
export type UnreadRules = {
/**
 * The level of ordinary messages in rooms that do not set their own.
 */
defaults: LevelDefaults,
/**
 * The level of each kind of message that names the user, in rooms that
 * do not set one level for them all.
 */
specials: SpecialLevels,
/**
 * Words that make a message special, as the user wrote them.
 */
keywords: Array<string>, keywordMatch: KeywordMatch,
/**
 * The rooms that set something of their own.
 */
rooms: Array<RoomUnreadRule>,
/**
 * The levels are the account's (`settings` stream): the backend goes by
 * what it knows of those, also while no UI runs, and by the ones given
 * here only where it knows nothing yet.
 */
fromSettings: boolean,
/**
 * The same for the keywords and how they match, which the account keeps
 * encrypted.
 */
keywordsFromSettings: boolean, };

export type UnreadTotals = { notifications: number, mentions: number, };

export type UploadParams = { file: FileRef,
/**
 * The media type the homeserver stores the file under.
 */
mimeType: string,
/**
 * A name for this upload, to hear how far it got: while it runs, the
 * connection that asked gets `uploadProgress` events
 * ([`UploadProgress`]) that carry this name.
 */
progress?: string, };

/**
 * The data of an `uploadProgress` event: how much of the file named
 * `progress` went to the homeserver.
 */
export type UploadProgress = { progress: string, current: number, total: number, };

export type Uploaded = {
/**
 * The `mxc://` address of the file.
 */
url: string, };

export type UserParams = { userId: string, };

/**
 * What the homeserver last said about a user. The `presence` stream is
 * keyed by `userId`.
 */
export type UserPresence = { userId: string, presence: PresenceState, statusMsg?: string,
/**
 * The homeserver counts the user as using a client right now.
 */
currentlyActive: boolean,
/**
 * When the user was last active, in milliseconds since the epoch, as
 * far as the homeserver knows.
 */
lastActiveTs?: number,
/**
 * When the homeserver said so, in milliseconds since the epoch.
 */
checkedTs: number,
/**
 * The last attempt to ask again failed: this may be out of date.
 */
stale: boolean, };

/**
 * When a user last spoke in a room, and when the account last mentioned
 * them there in a message it sent, as far as this device knows: what
 * orders the room's suggestions for a mention. Times are the events' on
 * the homeserver, in milliseconds. Kept on the device only.
 */
export type UserRecency = { userId: string,
/**
 * Their latest message, sticker or poll.
 */
spoke?: number,
/**
 * The account's latest sent message whose `m.mentions` names them.
 */
mentioned?: number, };

/**
 * A user as shown next to something they did.
 */
export type UserRef = { userId: string, displayName?: string, avatarUrl?: string, };

/**
 * Where the account has met a user, as far as this device knows. Members
 * of large rooms load lazily, so a room can be missing from either list.
 */
export type UserRooms = {
/**
 * The joined rooms the user is in as well.
 */
shared: Array<string>,
/**
 * The joined rooms the user is banned from.
 */
bannedIn: Array<string>, };

/**
 * Whether the account vouches for a user's identity.
 */
export type UserVerification = {
/**
 * Whether the user has set encryption up; one without an identity
 * cannot be verified.
 */
hasIdentity: boolean,
/**
 * Whether the account verified the user's identity (for the account
 * itself: whether this device trusts it).
 */
verified: boolean, };

export type UsersParams = { userIds: Array<string>, };

/**
 * A verification between this device and another device of the account,
 * or between the account and another user. The `verification` stream
 * carries the one under way, or the last one.
 */
export type Verification = {
/**
 * Names the verification in commands.
 */
flowId: string,
/**
 * Whether the other side asked, and not this one.
 */
incoming: boolean,
/**
 * Who is on the other side: the account itself when another of its
 * devices is.
 */
otherUserId: string,
/**
 * The room the verification goes through, when it is not sent from
 * device to device: a direct chat with the other user.
 */
roomId?: string,
/**
 * The device on the other side, once it is known.
 */
otherDeviceId?: string, otherDeviceName?: string,
/**
 * The Ed25519 key of the device on the other side, unpadded base64, as
 * the verification compared it: a device that took its ID since has
 * other keys.
 */
otherDeviceKey?: string, phase: VerificationPhase,
/**
 * In the `ready` phase: a code for the other side to scan, when it can.
 */
qrCode?: QrCode,
/**
 * In the `ready` phase: whether the other side shows a code that this
 * device can scan, with `verification.scan`.
 */
canScan: boolean,
/**
 * Set when a QR code was scanned, from the `compare` phase on. In the
 * `compare` phase the other side scanned this device's code, and the
 * user says whether it shows that it worked; there are no emoji.
 */
scanned?: QrScanned,
/**
 * What to compare, from the `compare` phase on: seven emoji when both
 * devices can show them.
 */
emojis?: Array<VerificationEmoji>,
/**
 * The same as three numbers, for a device that cannot show emoji.
 */
decimals?: Array<number>,
/**
 * Why it was canceled, in English, said from its code; none when the
 * code adds nothing to the phase.
 */
cancelReason?: string,
/**
 * Whether it was this device that canceled.
 */
cancelledHere: boolean,
/**
 * Whether it was canceled because the keys compared did not match what
 * the devices know: someone may stand between the two sides.
 */
keysMismatched: boolean,
/**
 * In the `deviceOnly` phase: why the account does not vouch for the
 * other user.
 */
deviceOnly?: DeviceOnly,
/**
 * In the `deviceOnly` phase: whether the other user's device was
 * verified.
 */
deviceVerified: boolean,
/**
 * In the `cancelled` phase: another device of the account took up or
 * ended the request, which this device had not answered.
 */
endedElsewhere?: EndedElsewhere,
/**
 * In the `cancelled` phase of a request this device sent: the answers
 * crossed, as when two of the other side's devices answered at once,
 * and another device may have answered first. Asking again starts over.
 */
crossed: boolean,
/**
 * For a request this device sent to one device of the account, with
 * `crypto.requestDeviceVerification`: that device, which asking again
 * asks again, and no other.
 */
askedDevice?: string,
/**
 * In the `confirmed` phase of a code this device scanned: why the answer
 * to it did not reach the other side. Every view of the verification
 * offers to send it again (`verification.scan` once more).
 */
answerFailed?: string,
/**
 * In the `cancelled` phase of a request another device of the account
 * sent to this one: it ran out before it was answered, also while the
 * app was not running, and `otherDeviceId` can be asked in turn with
 * `crypto.requestDeviceVerification`, replacing this one. Shown until
 * that, or until `verification.cancel`.
 */
expired: boolean,
/**
 * When a request can no longer be answered, in milliseconds since the
 * epoch, where its event says when it was sent.
 */
expiresAt?: number, };

/**
 * One of the seven emoji both devices show.
 */
export type VerificationEmoji = { symbol: string,
/**
 * What the emoji shows, in English: "Dog".
 */
description: string, };

export type VerificationParams = { flowId: string, };

/**
 * How far a verification has come.
 */
export type VerificationPhase = "requested" | "ready" | "compare" | "confirmed" | "done" | "deviceOnly" | "cancelled";

export type VirtualItem = { "t": "dateDivider", ts: number, } | { "t": "readMarker" } | { "t": "timelineStart" };

export type WarmParams = { roomId: string,
/**
 * What the timeline will be opened with; see `TimelineParams`.
 */
showHidden: boolean, };

/**
 * Why an account was shown as ended or unable to start: only values the
 * backend chose from fixed lists, never anything a homeserver or an error
 * message said.
 */
export type WhyEnded = {
/**
 * When it was noted: milliseconds since 1970, UTC.
 */
at: number, what: WhyEndedWhat,
/**
 * The homeserver called it a soft logout.
 */
softLogout?: boolean,
/**
 * A refused renewal of the sign-in came before it.
 */
refreshRefused: boolean,
/**
 * The HTTP status noted for that refused renewal.
 */
refreshStatus?: number,
/**
 * For a start that failed: the error's code.
 */
error?: ErrorCode, };

export type WhyEndedWhat = "tokenRefused" | "startFailed";

/** Every command: its parameters and its result. */
export interface Commands {
  'app.hello': { params: HelloParams; result: Hello };
  'app.state': { params: Empty; result: AppState };
  'app.dismissSessionsLeft': { params: DismissSessionsLeft; result: null };
  'app.dismissRetired': { params: DismissRetired; result: null };
  'accounts.beginLogin': { params: BeginLoginParams; result: BeginLogin };
  'accounts.confirmRecovery': { params: ConfirmRecoveryParams; result: string };
  'accounts.remove': { params: RemoveParams; result: Removed };
  'accounts.reorder': { params: ReorderParams; result: null };
  'accounts.setLabel': { params: SetLabelParams; result: null };
  'accounts.setActive': { params: AccountParams; result: null };
  'push.setToken': { params: SetPushTokenParams; result: null };
  'prefetch.state': { params: Empty; result: PrefetchState };
  'prefetch.setSettings': { params: PrefetchSettings; result: null };
  'prefetch.clear': { params: Empty; result: null };
  'storage.use': { params: Empty; result: StorageUse };
  'auth.discover': { params: DiscoverParams; result: ServerInfo };
  'auth.loginPassword': { params: LoginPasswordParams; result: LoggedIn };
  'auth.ssoUrl': { params: SsoUrlParams; result: SsoUrl };
  'auth.loginToken': { params: LoginTokenParams; result: LoggedIn };
  'auth.loginSso': { params: LoginSsoParams; result: LoggedIn };
  'auth.loginQr': { params: LoginQrParams; result: LoggedIn };
  'auth.qrCheckCode': { params: QrCheckCodeParams; result: null };
  'auth.qrCancel': { params: QrCancelParams; result: null };
  'auth.registerFlows': { params: RegisterFlowsParams; result: RegisterFlows };
  'auth.register': { params: RegisterParams; result: Registered };
  'auth.resetPassword': { params: ResetPasswordParams; result: null };
  'auth.logout': { params: Empty; result: Removed };
  'timeline.paginate': { params: PaginateParams; result: Paginated };
  'timeline.fillGap': { params: FillGapParams; result: GapFilled };
  'threads.more': { params: RoomParams; result: ThreadsListed };
  'timeline.send': { params: SendParams; result: Sent };
  'timeline.sendConfirmed': { params: SendConfirmedParams; result: EventIdResult };
  'timeline.sendAttachment': { params: SendAttachmentParams; result: Sent };
  'timeline.edit': { params: EditParams; result: Edited };
  'timeline.cancelEdit': { params: CancelEditParams; result: null };
  'timeline.redact': { params: RedactParams; result: null };
  'timeline.react': { params: ReactParams; result: null };
  'emoji.importUsage': { params: ImportEmojiUsageParams; result: null };
  'timeline.retry': { params: ItemParams; result: null };
  'timeline.cancel': { params: ItemParams; result: Cancelled };
  'timeline.markRead': { params: MarkReadParams; result: null };
  'event.raw': { params: EventParams; result: JsonValue };
  'event.decryptionInfo': { params: EventParams; result: JsonValue };
  'event.item': { params: EventParams; result: EventItem };
  'room.create': { params: CreateRoomParams; result: RoomIdResult };
  'room.join': { params: JoinParams; result: RoomIdResult };
  'room.leave': { params: RoomParams; result: null };
  'prefetch.roomChoice': { params: RoomParams; result: RoomPrefetch };
  'prefetch.setRoomChoice': { params: SetRoomPrefetchParams; result: null };
  'prefetch.setLinkPreviews': { params: PrefetchLinkPreviews; result: null };
  'room.forget': { params: RoomParams; result: null };
  'room.invite': { params: MemberActionParams; result: InviteResult };
  'room.shareHistory': { params: MemberParams; result: HistoryShare };
  'room.kick': { params: MemberActionParams; result: null };
  'room.ban': { params: MemberActionParams; result: null };
  'room.unban': { params: MemberActionParams; result: null };
  'room.setState': { params: SetStateParams; result: EventIdResult };
  'room.setPinned': { params: SetPinnedParams; result: null };
  'room.getState': { params: GetStateParams; result: Array<JsonValue> };
  'room.getStates': { params: GetStatesParams; result: Array<RoomStates> };
  'room.setTyping': { params: TypingParams; result: null };
  'room.dropTyping': { params: RoomParams; result: null };
  'room.prepareToEncrypt': { params: RoomParams; result: boolean };
  'room.loadDeparted': { params: RoomParams; result: null };
  'room.via': { params: RoomParams; result: Array<string> };
  'room.eventAt': { params: EventAtParams; result: EventIdResult };
  'room.markRead': { params: MarkRoomReadParams; result: null };
  'rooms.markRead': { params: MarkRoomsReadParams; result: Array<string> };
  'notifications.list': { params: ListNotificationsParams; result: NotificationsPage };
  'notifications.stillUnread': { params: StillUnreadParams; result: Array<boolean> };
  'notifications.canDeliver': { params: CanDeliverParams; result: Deliverable | null };
  'notifications.inFront': { params: InFrontParams; result: null };
  'notifications.local': { params: Empty; result: Array<ListedNotification> };
  'notifications.setRules': { params: UnreadRules; result: null };
  'notifications.muteRoom': { params: MuteRoomParams; result: null };
  'notifications.setBlockedMention': { params: SetBlockedMentionParams; result: null };
  'notifications.ack': { params: AckParams; result: null };
  'room.mentions': { params: MentionsParams; result: Mentions };
  'room.mention': { params: MentionParams; result: Mention };
  'room.mentionNames': { params: RoomParams; result: Array<string> };
  'room.mentionsLoaded': { params: MentionsParams; result: Mentions };
  'room.stopMentions': { params: StopMentionsParams; result: null };
  'room.warm': { params: WarmParams; result: null };
  'search.messages': { params: SearchParams; result: SearchPage };
  'search.count': { params: SearchFilter; result: SearchTotal };
  'search.suggest': { params: SuggestParams; result: Suggestions };
  'search.emoji': { params: EmojiParams; result: EmojiAliases };
  'search.message': { params: MessageParams; result: MessageHit };
  'search.pickRoom': { params: PickRoomParams; result: null };
  'search.forgetRoom': { params: ForgetRoomParams; result: null };
  'search.reset': { params: ResetIndexParams; result: null };
  'search.setIndexing': { params: SetIndexingParams; result: null };
  'room.checkMembership': { params: RoomParams; result: null };
  'settings.set': { params: SetSettingsParams; result: null };
  'settings.offer': { params: OfferSettingsParams; result: SettingsOffered };
  'settings.choose': { params: ChooseSettingsParams; result: null };
  'account.setData': { params: SetAccountDataParams; result: null };
  'account.arrange': { params: ArrangeParams; result: null };
  'account.listData': { params: ListAccountDataParams; result: Array<AccountDataEntry> };
  'account.clearCache': { params: Empty; result: null };
  'account.deactivate': { params: DeactivateParams; result: Deactivated };
  'account.deletionCheck': { params: Empty; result: DeletionLook };
  'account.finishDeletion': { params: Empty; result: Deactivated };
  'account.notePageDeletion': { params: NotePageDeletion; result: null };
  'crypto.recover': { params: RecoverParams; result: null };
  'crypto.enableRecovery': { params: EnableRecoveryParams; result: RecoveryKey };
  'crypto.resetIdentity': { params: ResetIdentityParams; result: RecoveryKey };
  'crypto.cancelReset': { params: CancelResetParams; result: null };
  'crypto.stagedRecoveryKey': { params: Empty; result: StagedRecoveryKey };
  'crypto.changeRecoveryKey': { params: EnableRecoveryParams; result: RecoveryKey };
  'crypto.keepRecoveryKey': { params: KeyChangeParams; result: null };
  'crypto.dropRecoveryKey': { params: KeyChangeParams; result: null };
  'crypto.backupDeletionPlan': { params: Empty; result: BackupDeletionPlan };
  'crypto.deleteBackup': { params: BackupToDelete; result: BackupDeletion };
  'crypto.setUpBackup': { params: RecoverParams; result: null };
  'crypto.backupInfo': { params: Empty; result: BackupInfo };
  'crypto.restoreBackup': { params: Empty; result: RestoredBackup };
  'crypto.exportKeys': { params: ExportKeysParams; result: ExportedKeys };
  'crypto.importKeys': { params: ImportKeysParams; result: ImportedKeys };
  'devices.linkSupport': { params: Empty; result: QrLoginSupport | null };
  'devices.link': { params: LinkDeviceParams; result: null };
  'devices.linkCheckCode': { params: QrCheckCodeParams; result: null };
  'devices.linkCancel': { params: QrCancelParams; result: null };
  'devices.rename': { params: RenameDeviceParams; result: null };
  'devices.delete': { params: DeleteDevicesParams; result: null };
  'devices.refresh': { params: Empty; result: null };
  'devices.accountManagement': { params: AccountManagementParams; result: AccountManagement };
  'verification.request': { params: RequestVerificationParams; result: null };
  'verification.requestUser': { params: RequestUserVerificationParams; result: null };
  'crypto.requestDeviceVerification': { params: RequestDeviceVerificationParams; result: null };
  'user.verification': { params: UserParams; result: UserVerification };
  'verification.accept': { params: AcceptVerificationParams; result: null };
  'verification.startSas': { params: VerificationParams; result: null };
  'verification.scan': { params: ScanVerificationParams; result: null };
  'verification.confirm': { params: VerificationParams; result: null };
  'verification.cancel': { params: CancelVerificationParams; result: null };
  'media.upload': { params: UploadParams; result: Uploaded };
  'media.cancelUpload': { params: CancelUploadParams; result: null };
  'profile.setDisplayName': { params: SetDisplayNameParams; result: null };
  'profile.setAvatar': { params: SetAvatarParams; result: null };
  'profile.refresh': { params: Empty; result: JsonValue };
  'session.networkChanged': { params: Empty; result: null };
  'session.syncStalls': { params: Empty; result: Array<SyncStall> };
  'presence.inUse': { params: Empty; result: null };
  'user.rooms': { params: UserParams; result: UserRooms };
  'user.namesShared': { params: NamesSharedParams; result: Array<string> };
  'user.ignore': { params: UsersParams; result: null };
  'user.unignore': { params: UsersParams; result: null };
  'user.giveUpVerification': { params: UsersParams; result: null };
  'homeserver.features': { params: Empty; result: HomeserverFeatures };
  'call.fromWidget': { params: FromWidgetParams; result: null };
  'call.transports': { params: Empty; result: RtcTransports };
  'call.decline': { params: RingRef; result: null };
  'raw.request': { params: RawRequestParams; result: JsonValue };
}

/** Every question the backend may put to the user: what it sends, and the answer. */
export interface Asks {
  uia: { data: UiaAsk; answer: UiaAnswer };
  approve: { data: ApproveAsk; answer: Approved };
}

/** Every stream: its parameters and what it carries. */
export interface Streams {
  'accounts': { params: Empty; shape: 'keyed'; item: AccountSummary; snapshot: Array<AccountSummary>; op: KeyedOp<AccountSummary> };
  'session': { params: Empty; shape: 'value'; item: Session; snapshot: Session; op: never };
  'inView': { params: Empty; shape: 'value'; item: boolean; snapshot: boolean; op: never };
  'keyBackup': { params: Empty; shape: 'value'; item: KeyBackup; snapshot: KeyBackup; op: never };
  'rooms': { params: Empty; shape: 'keyed'; item: RoomSummary; snapshot: Array<RoomSummary>; op: KeyedOp<RoomSummary> };
  'spaces': { params: Empty; shape: 'keyed'; item: SpaceNode; snapshot: Array<SpaceNode>; op: KeyedOp<SpaceNode> };
  'room': { params: RoomParams; shape: 'value'; item: RoomDetails; snapshot: RoomDetails; op: never };
  'timeline': { params: TimelineParams; shape: 'list'; item: TimelineItem; snapshot: Array<TimelineItem>; op: ListOp<TimelineItem> };
  'threads': { params: RoomParams; shape: 'keyed'; item: RoomThread; snapshot: Array<RoomThread>; op: KeyedOp<RoomThread> };
  'members': { params: RoomParams; shape: 'keyed'; item: Member; snapshot: Array<Member>; op: KeyedOp<Member> };
  'mentionRecency': { params: RoomParams; shape: 'value'; item: Array<UserRecency>; snapshot: Array<UserRecency>; op: never };
  'roomState': { params: RoomStateParams; shape: 'keyed'; item: RoomStateEvent; snapshot: Array<RoomStateEvent>; op: KeyedOp<RoomStateEvent> };
  'typing': { params: RoomParams; shape: 'value'; item: Array<string>; snapshot: Array<string>; op: never };
  'eventChanges': { params: RoomParams; shape: 'value'; item: EventChanges; snapshot: EventChanges; op: never };
  'typingRooms': { params: Empty; shape: 'keyed'; item: RoomTyping; snapshot: Array<RoomTyping>; op: KeyedOp<RoomTyping> };
  'devices': { params: Empty; shape: 'value'; item: DeviceList; snapshot: DeviceList; op: never };
  'auth.qr': { params: Empty; shape: 'value'; item: QrLogin | null; snapshot: QrLogin | null; op: never };
  'devices.link': { params: Empty; shape: 'value'; item: QrLogin | null; snapshot: QrLogin | null; op: never };
  'verification': { params: Empty; shape: 'value'; item: Verification | null; snapshot: Verification | null; op: never };
  'userVerification': { params: UserParams; shape: 'value'; item: UserVerification; snapshot: UserVerification; op: never };
  'replacedPeople': { params: RoomParams; shape: 'value'; item: Array<string>; snapshot: Array<string>; op: never };
  'heldHistory': { params: RoomParams; shape: 'value'; item: Array<HeldHistory>; snapshot: Array<HeldHistory>; op: never };
  'userRooms': { params: UserParams; shape: 'value'; item: UserRooms; snapshot: UserRooms; op: never };
  'readers': { params: ReadersParams; shape: 'value'; item: Array<string>; snapshot: Array<string>; op: never };
  'searchIndex': { params: Empty; shape: 'value'; item: IndexState; snapshot: IndexState; op: never };
  'notifications': { params: NotificationsParams; shape: 'value'; item: Notification | null; snapshot: Notification | null; op: never };
  'blockedMentions': { params: Empty; shape: 'value'; item: BlockedMentions; snapshot: BlockedMentions; op: never };
  'readElsewhere': { params: Empty; shape: 'value'; item: ReadElsewhere | null; snapshot: ReadElsewhere | null; op: never };
  'push': { params: Empty; shape: 'value'; item: PushState; snapshot: PushState; op: never };
  'settings': { params: Empty; shape: 'value'; item: AccountSettings; snapshot: AccountSettings; op: never };
  'accountData': { params: AccountDataParams; shape: 'value'; item: JsonValue | null; snapshot: JsonValue | null; op: never };
  'accountDataEvents': { params: ListAccountDataParams; shape: 'keyed'; item: AccountDataEntry; snapshot: Array<AccountDataEntry>; op: KeyedOp<AccountDataEntry> };
  'presence': { params: PresenceParams; shape: 'keyed'; item: UserPresence; snapshot: Array<UserPresence>; op: KeyedOp<UserPresence> };
  'ownPresence': { params: Empty; shape: 'value'; item: OwnPresence; snapshot: OwnPresence; op: never };
  'call': { params: CallParams; shape: 'value'; item: CallUpdate; snapshot: CallUpdate; op: never };
  'incomingCalls': { params: Empty; shape: 'value'; item: Array<IncomingCall>; snapshot: Array<IncomingCall>; op: never };
  'recentEmoji': { params: Empty; shape: 'value'; item: RecentEmoji; snapshot: RecentEmoji; op: never };
}

/** What the transport needs to know about each command at run time. */
export const COMMANDS = {
  'app.hello': { scope: 'app' },
  'app.state': { scope: 'app' },
  'app.dismissSessionsLeft': { scope: 'app' },
  'app.dismissRetired': { scope: 'app' },
  'accounts.beginLogin': { scope: 'app' },
  'accounts.confirmRecovery': { scope: 'app' },
  'accounts.remove': { scope: 'app' },
  'accounts.reorder': { scope: 'app' },
  'accounts.setLabel': { scope: 'app' },
  'accounts.setActive': { scope: 'app' },
  'push.setToken': { scope: 'app' },
  'prefetch.state': { scope: 'app' },
  'prefetch.setSettings': { scope: 'app' },
  'prefetch.clear': { scope: 'app' },
  'storage.use': { scope: 'app' },
  'auth.discover': { scope: 'account' },
  'auth.loginPassword': { scope: 'account' },
  'auth.ssoUrl': { scope: 'account' },
  'auth.loginToken': { scope: 'account' },
  'auth.loginSso': { scope: 'account' },
  'auth.loginQr': { scope: 'account' },
  'auth.qrCheckCode': { scope: 'account' },
  'auth.qrCancel': { scope: 'account' },
  'auth.registerFlows': { scope: 'account' },
  'auth.register': { scope: 'account' },
  'auth.resetPassword': { scope: 'account' },
  'auth.logout': { scope: 'account' },
  'timeline.paginate': { scope: 'account' },
  'timeline.fillGap': { scope: 'account' },
  'threads.more': { scope: 'account' },
  'timeline.send': { scope: 'account' },
  'timeline.sendConfirmed': { scope: 'account' },
  'timeline.sendAttachment': { scope: 'account' },
  'timeline.edit': { scope: 'account' },
  'timeline.cancelEdit': { scope: 'account' },
  'timeline.redact': { scope: 'account' },
  'timeline.react': { scope: 'account' },
  'emoji.importUsage': { scope: 'account' },
  'timeline.retry': { scope: 'account' },
  'timeline.cancel': { scope: 'account' },
  'timeline.markRead': { scope: 'account' },
  'event.raw': { scope: 'account' },
  'event.decryptionInfo': { scope: 'account' },
  'event.item': { scope: 'account' },
  'room.create': { scope: 'account' },
  'room.join': { scope: 'account' },
  'room.leave': { scope: 'account' },
  'prefetch.roomChoice': { scope: 'account' },
  'prefetch.setRoomChoice': { scope: 'account' },
  'prefetch.setLinkPreviews': { scope: 'account' },
  'room.forget': { scope: 'account' },
  'room.invite': { scope: 'account' },
  'room.shareHistory': { scope: 'account' },
  'room.kick': { scope: 'account' },
  'room.ban': { scope: 'account' },
  'room.unban': { scope: 'account' },
  'room.setState': { scope: 'account' },
  'room.setPinned': { scope: 'account' },
  'room.getState': { scope: 'account' },
  'room.getStates': { scope: 'account' },
  'room.setTyping': { scope: 'account' },
  'room.dropTyping': { scope: 'account' },
  'room.prepareToEncrypt': { scope: 'account' },
  'room.loadDeparted': { scope: 'account' },
  'room.via': { scope: 'account' },
  'room.eventAt': { scope: 'account' },
  'room.markRead': { scope: 'account' },
  'rooms.markRead': { scope: 'account' },
  'notifications.list': { scope: 'account' },
  'notifications.stillUnread': { scope: 'account' },
  'notifications.canDeliver': { scope: 'account' },
  'notifications.inFront': { scope: 'account' },
  'notifications.local': { scope: 'account' },
  'notifications.setRules': { scope: 'account' },
  'notifications.muteRoom': { scope: 'account' },
  'notifications.setBlockedMention': { scope: 'account' },
  'notifications.ack': { scope: 'account' },
  'room.mentions': { scope: 'account' },
  'room.mention': { scope: 'account' },
  'room.mentionNames': { scope: 'account' },
  'room.mentionsLoaded': { scope: 'account' },
  'room.stopMentions': { scope: 'account' },
  'room.warm': { scope: 'account' },
  'search.messages': { scope: 'account' },
  'search.count': { scope: 'account' },
  'search.suggest': { scope: 'account' },
  'search.emoji': { scope: 'account' },
  'search.message': { scope: 'account' },
  'search.pickRoom': { scope: 'account' },
  'search.forgetRoom': { scope: 'account' },
  'search.reset': { scope: 'account' },
  'search.setIndexing': { scope: 'account' },
  'room.checkMembership': { scope: 'account' },
  'settings.set': { scope: 'account' },
  'settings.offer': { scope: 'account' },
  'settings.choose': { scope: 'account' },
  'account.setData': { scope: 'account' },
  'account.arrange': { scope: 'account' },
  'account.listData': { scope: 'account' },
  'account.clearCache': { scope: 'account' },
  'account.deactivate': { scope: 'account' },
  'account.deletionCheck': { scope: 'account' },
  'account.finishDeletion': { scope: 'account' },
  'account.notePageDeletion': { scope: 'account' },
  'crypto.recover': { scope: 'account' },
  'crypto.enableRecovery': { scope: 'account' },
  'crypto.resetIdentity': { scope: 'account' },
  'crypto.cancelReset': { scope: 'account' },
  'crypto.stagedRecoveryKey': { scope: 'account' },
  'crypto.changeRecoveryKey': { scope: 'account' },
  'crypto.keepRecoveryKey': { scope: 'account' },
  'crypto.dropRecoveryKey': { scope: 'account' },
  'crypto.backupDeletionPlan': { scope: 'account' },
  'crypto.deleteBackup': { scope: 'account' },
  'crypto.setUpBackup': { scope: 'account' },
  'crypto.backupInfo': { scope: 'account' },
  'crypto.restoreBackup': { scope: 'account' },
  'crypto.exportKeys': { scope: 'account' },
  'crypto.importKeys': { scope: 'account' },
  'devices.linkSupport': { scope: 'account' },
  'devices.link': { scope: 'account' },
  'devices.linkCheckCode': { scope: 'account' },
  'devices.linkCancel': { scope: 'account' },
  'devices.rename': { scope: 'account' },
  'devices.delete': { scope: 'account' },
  'devices.refresh': { scope: 'account' },
  'devices.accountManagement': { scope: 'account' },
  'verification.request': { scope: 'account' },
  'verification.requestUser': { scope: 'account' },
  'crypto.requestDeviceVerification': { scope: 'account' },
  'user.verification': { scope: 'account' },
  'verification.accept': { scope: 'account' },
  'verification.startSas': { scope: 'account' },
  'verification.scan': { scope: 'account' },
  'verification.confirm': { scope: 'account' },
  'verification.cancel': { scope: 'account' },
  'media.upload': { scope: 'account' },
  'media.cancelUpload': { scope: 'account' },
  'profile.setDisplayName': { scope: 'account' },
  'profile.setAvatar': { scope: 'account' },
  'profile.refresh': { scope: 'account' },
  'session.networkChanged': { scope: 'account' },
  'session.syncStalls': { scope: 'account' },
  'presence.inUse': { scope: 'account' },
  'user.rooms': { scope: 'account' },
  'user.namesShared': { scope: 'account' },
  'user.ignore': { scope: 'account' },
  'user.unignore': { scope: 'account' },
  'user.giveUpVerification': { scope: 'account' },
  'homeserver.features': { scope: 'account' },
  'call.fromWidget': { scope: 'account' },
  'call.transports': { scope: 'account' },
  'call.decline': { scope: 'account' },
  'raw.request': { scope: 'account' },
} as const;

/** What the replica needs to know about each stream at run time. */
export const STREAMS = {
  'accounts': { scope: 'app', shape: 'keyed', key: 'account' },
  'session': { scope: 'account', shape: 'value' },
  'inView': { scope: 'account', shape: 'value' },
  'keyBackup': { scope: 'account', shape: 'value' },
  'rooms': { scope: 'account', shape: 'keyed', key: 'roomId' },
  'spaces': { scope: 'account', shape: 'keyed', key: 'roomId' },
  'room': { scope: 'account', shape: 'value' },
  'timeline': { scope: 'account', shape: 'list' },
  'threads': { scope: 'account', shape: 'keyed', key: 'rootId' },
  'members': { scope: 'account', shape: 'keyed', key: 'userId' },
  'mentionRecency': { scope: 'account', shape: 'value' },
  'roomState': { scope: 'account', shape: 'keyed', key: 'stateKey' },
  'typing': { scope: 'account', shape: 'value' },
  'eventChanges': { scope: 'account', shape: 'value' },
  'typingRooms': { scope: 'account', shape: 'keyed', key: 'roomId' },
  'devices': { scope: 'account', shape: 'value' },
  'auth.qr': { scope: 'account', shape: 'value' },
  'devices.link': { scope: 'account', shape: 'value' },
  'verification': { scope: 'account', shape: 'value' },
  'userVerification': { scope: 'account', shape: 'value' },
  'replacedPeople': { scope: 'account', shape: 'value' },
  'heldHistory': { scope: 'account', shape: 'value' },
  'userRooms': { scope: 'account', shape: 'value' },
  'readers': { scope: 'account', shape: 'value' },
  'searchIndex': { scope: 'account', shape: 'value' },
  'notifications': { scope: 'account', shape: 'value' },
  'blockedMentions': { scope: 'account', shape: 'value' },
  'readElsewhere': { scope: 'account', shape: 'value' },
  'push': { scope: 'account', shape: 'value' },
  'settings': { scope: 'account', shape: 'value' },
  'accountData': { scope: 'account', shape: 'value' },
  'accountDataEvents': { scope: 'account', shape: 'keyed', key: 'type' },
  'presence': { scope: 'account', shape: 'keyed', key: 'userId' },
  'ownPresence': { scope: 'account', shape: 'value' },
  'call': { scope: 'account', shape: 'value' },
  'incomingCalls': { scope: 'account', shape: 'value' },
  'recentEmoji': { scope: 'account', shape: 'value' },
} as const;

/** Where each setting is kept in the account, and the careful side of the private ones that have one. */
export const SETTINGS = {
  'theme': { part: 'you' },
  'monochrome': { part: 'you' },
  'markdown': { part: 'you' },
  'mentionNames': { part: 'you' },
  'messageLayout': { part: 'you' },
  'messageSpacing': { part: 'you' },
  'pictureNameColors': { part: 'you' },
  'showMembership': { part: 'you' },
  'showProfileChanges': { part: 'you' },
  'linkPreviews': { part: 'you' },
  'pictureRows': { part: 'you' },
  'pictureThumbnails': { part: 'you' },
  'pictureShrink': { part: 'you' },
  'pictureHoverFit': { part: 'you' },
  'compress': { part: 'you' },
  'compress.quality': { part: 'you' },
  'compress.askHuge': { part: 'you' },
  'compress.lossy': { part: 'you' },
  'compress.lossless': { part: 'you' },
  'compress.transparent': { part: 'you' },
  'compress.animated': { part: 'you' },
  'callOwnTile': { part: 'you' },
  'callReactions': { part: 'you' },
  'callWaitTimes': { part: 'you' },
  'callSounds': { part: 'you' },
  'callBlur': { part: 'you' },
  'askBeforeLinks': { part: 'youPrivate', careful: true },
  'clock24': { part: 'youPrivate' },
  'dateFormat': { part: 'youPrivate' },
  'showDeleted': { part: 'youPrivate' },
  'levels.dm': { part: 'account' },
  'levels.encryptedDm': { part: 'account' },
  'levels.room': { part: 'account' },
  'levels.encryptedRoom': { part: 'account' },
  'levels.userMention': { part: 'account' },
  'levels.displayName': { part: 'account' },
  'levels.username': { part: 'account' },
  'levels.roomMention': { part: 'account' },
  'levels.atRoom': { part: 'account' },
  'levels.keyword': { part: 'account' },
  'whoIsOnline': { part: 'account' },
  'activity': { part: 'accountPrivate', careful: false },
  'encryptedPreviews': { part: 'accountPrivate', careful: false },
  'keywordMatch': { part: 'accountPrivate' },
} as const satisfies Record<SettingKey, { part: SettingsPart; careful?: boolean }>;

/** What the name of a keyword's entry starts with. */
export const KEYWORD_PREFIX = 'keyword:';
/** What the name of an added server's entry starts with. */
export const EXPLORE_SERVER_PREFIX = 'exploreServer:';
