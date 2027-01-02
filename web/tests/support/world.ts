// A small invented world behind the whole app: one account (and more, where a
// suite signs them in), its rooms, their people and their messages, played by
// the mock backend. It answers commands
// the way the real backend does (a sent message comes back through the
// timeline, a reaction joins its group, a read clears the count), so a suite
// sees what a person would see after acting, and `window.mockBackend.calls()`
// has what the app asked for.
//
// A suite changes the world from outside through `window.world`.

import { namesShared } from './namesShared';
import type { BackendError, CommandName } from '../../src/backend/client';
import type {
  AccountPhase,
  Commands,
  DroppedSend,
  ErrorCode,
  EventItem,
  EventSummary,
  HeldHistory,
  HistoryShare,
  InviteResult,
  JsonValue,
  ListOp,
  ListedNotification,
  MatrixErrorInfo,
  Member,
  PresenceState,
  ReactionGroup,
  RoomDetails,
  RoomStateEvent,
  RoomSummary,
  RoomThread,
  SearchHit,
  SearchPage,
  Session,
  SpaceNode,
  TimelineItem,
  TimelineParams,
  Unread,
  UserPresence,
  UserRooms,
  UserVerification,
} from '../../src/backend/protocol.gen';
import {
  KeyedFixture,
  ListFixture,
  MockBackend,
  ValueFixture,
  backendError,
  toErrorData,
  deferred,
} from './mockBackend';
import type { CommandHandler, Deferred } from './mockBackend';
import { arrangedContent, arrangedType } from './arrange';
import { eventItem, member, noUnread, roomDetails, roomSummary, textBody } from './fixtures';

export const ME = '@robin:example.org';
/** The other account of the same person, in the same rooms, if the suite wants one. */
const ALSO_ME = '@wren:example.org';
const ADA = '@ada:example.org';
const BRAM = '@bram:example.org';
const CLEO = '@cleo:example.org';
const DOV = '@dov:example.org';
const EDDA = '@edda:example.org';

const NAMES: Record<string, string> = {
  [ME]: 'Robin Vale',
  [ADA]: 'Ada Quill',
  [BRAM]: 'Bram Tenfold',
  [CLEO]: 'Cleo Marsh',
  [DOV]: 'Dov Ashby',
  [EDDA]: 'Edda Finch',
};

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Everyone may talk; only a moderator removes others' messages, and so on. */
const POWER_LEVELS = {
  users: { [ADA]: 100, [ME]: 50 },
  users_default: 0,
  events: { 'm.room.name': 50, 'm.room.topic': 50, 'm.room.pinned_events': 50 },
  events_default: 0,
  state_default: 50,
  invite: 0,
  kick: 50,
  ban: 50,
  redact: 50,
};

/** An event as a suite writes it; the rest gets its usual value. */
export type EventFields = Partial<EventItem> & {
  id: string;
  sender: string;
  /** A text message's words, in place of a whole `body`. */
  text?: string;
};

/** One room: what the backend knows, and what of its history is loaded. */
type RoomWorld = {
  summary: RoomSummary;
  details: Omit<RoomDetails, 'summary'>;
  members: Member[];
  events: EventItem[];
  /** How many of the newest events the live timeline holds. */
  loaded: number;
  state: Record<string, RoomStateEvent[]>;
  typing: string[];
  /** Why a member was put out or invited, for those with a reason. */
  reasons: Record<string, string | undefined>;
};

/** A room as a suite writes it; the rest gets its usual value. */
export type SummaryFields = Partial<RoomSummary> & Pick<RoomSummary, 'roomId' | 'name'>;

/** What a suite says of another account that is signed in on this device. */
export type OtherAccount = {
  account: string;
  displayName: string;
  rooms?: SummaryFields[];
  spaces?: SpaceNode[];
};

type OtherLists = { rooms: KeyedFixture<'rooms'>; spaces: KeyedFixture<'spaces'> };

type RoomFields = {
  summary: SummaryFields;
  details?: Partial<Omit<RoomDetails, 'summary'>>;
  members?: Member[];
  events?: EventItem[];
  loaded?: number;
};

const person = (userId: string, fields: Partial<Member> = {}): Member =>
  member({
    userId,
    displayName: NAMES[userId],
    powerLevel: 0,
    ...fields,
  });

/** What a suite can have different from the start on (`window.worldStart`). */
export type WorldStart = {
  /** What the homeserver says of what it can. */
  capabilities?: JsonValue;
  /** Where the homeserver is, for a suite that has a server for its media. */
  homeserver?: string;
  /** The account's own picture. */
  ownPicture?: string;
  /** Another account that is logged in here. */
  otherAccount?: { userId: string; displayName: string };
  /** The largest file the homeserver takes, in bytes. */
  uploadLimit?: number;
  /** A second account is signed in, Wren Vale, who is in the same rooms. */
  secondAccount?: boolean;
};

declare global {
  interface Window {
    worldStart?: WorldStart;
    /** Calls of `window.world` made before the app starts. */
    worldAtStart?: [keyof Omit<WorldControl, 'now'>, ...unknown[]][];
  }
}

/** What the homeserver tells of a room to someone who is not in it. */
type SummaryThere = { room_id: string; [field: string]: JsonValue };

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

const eventOf = (item: TimelineItem): EventItem | undefined =>
  item.kind === 'event' ? item : undefined;

/** The whole event for what a suite wrote. */
const fullEvent = ({ text, ...fields }: EventFields): EventItem => {
  const isOwn = fields.sender === ME;
  const { kind, ...item } = eventItem({
    eventId: fields.id,
    senderProfile: { userId: fields.sender, displayName: NAMES[fields.sender] },
    isOwn,
    editable: isOwn && (fields.body === undefined || fields.body.t === 'message'),
    ...(text === undefined ? {} : { body: textBody(text) }),
    ...fields,
  }) as { kind: 'event' } & EventItem;
  return item;
};

const summaryOf = (event: EventItem): EventSummary => ({
  eventId: event.eventId,
  sender: event.sender,
  senderProfile: event.senderProfile,
  ts: event.ts,
  body: event.body,
  local: event.eventId === undefined,
  failed: event.sendState?.t === 'failed',
});

/** What a room with this many unread messages says; every one is counted. */
const unreadOf = (fields: Partial<Unread>): Unread => {
  const messages = fields.messages ?? 0;
  const notifications = fields.notifications ?? messages;
  const seen = messages > 0 && !fields.muted;
  return {
    ...noUnread(),
    notifications,
    listed: notifications,
    server: { notifications, highlights: fields.mentions ?? 0 },
    dot: seen,
    activity: seen,
    ...fields,
  };
};

const dayOf = (ts: number) => new Date(ts).toDateString();

/** What the events of a poll are called, but for the end. */
const POLL = 'org.matrix.msc3381.poll';

/** How many events around a message its own timeline starts with, each way. */
const AROUND = 12;

/** A message the account was notified about, as a suite names it. */
export type Notified = {
  roomId: string;
  id: string;
  /** The homeserver's list says it was read, whatever the room's own count has. */
  read?: boolean;
  /** Something else than the message's own `highlighted`. */
  highlight?: boolean;
};

/** Why the homeserver turns a request down. */
type Failure = { message: string; errcode?: string; retryAfterMs?: number };

type OpenTimeline = {
  params: TimelineParams;
  fixture: ListFixture<'timeline'>;
  /** The span of the room's events shown, for a timeline around an event. */
  from?: number;
  /** How many of the newest events are not in it yet. */
  behind?: number;
  /** How many of a thread's newest events are here, if not all (`loadThreadsBy`). */
  loaded?: number;
  /** For one held back: why it ends once it is let go. */
  refusal?: BackendError;
};

const sha256 = async (file: Blob): Promise<string> =>
  Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer())))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');

/** A file the backend took, with what it was to say of it. */
export type Attachment = {
  account: string | undefined;
  roomId: string;
  threadRoot?: string;
  filename: string;
  mimeType: string;
  size: number;
  /** The start of the file, as text. */
  text: string;
  content: JsonValue;
  replyTo?: string;
  thumbnail?: { mimeType: string; width: number; height: number; size: number };
  txnId?: string;
  /** Uploaded at once, as this device could not keep it. */
  direct: boolean;
};

type Refusal = { message: string; code: ErrorCode; matrix?: MatrixErrorInfo; once?: boolean };

export class World {
  readonly backend = new MockBackend({ account: ME, displayName: NAMES[ME] });

  private readonly start: WorldStart;

  /** The files the backend took, in order. */
  private readonly taken: Attachment[] = [];

  private readonly takenSums: Record<string, string> = {};

  readonly now = Date.now();

  private readonly rooms = new Map<string, RoomWorld>();

  private readonly timelines: OpenTimeline[] = [];

  private readonly roomList: KeyedFixture<'rooms'>;

  private readonly spaces: KeyedFixture<'spaces'>;

  private readonly typingRooms: KeyedFixture<'typingRooms'>;

  private verification?: ValueFixture<'verification'>;

  private searchIndex?: ValueFixture<'searchIndex'>;
  /** What the index finds whatever is searched, page by page (`setFindings`). */
  private findings?: SearchHit[][];
  /** Searches asked while they are held back (`holdSearches`). */
  private heldSearches?: { index: boolean; release: () => void }[];
  /** What each room's messages that changed since the start are told by. */
  private readonly changes = new Map<string, ValueFixture<'eventChanges'>>();

  /** The open lists of a room's threads. */
  private readonly threads = new Map<string, KeyedFixture<'threads'>>();

  /** What a suite says of single threads, such as what is unread in them. */
  private readonly threadFields = new Map<string, Map<string, Partial<RoomThread>>>();

  /** The rooms whose threads the homeserver lists page by page, and how many are. */
  private readonly threadPages = new Map<string, { listed: number; page: number }>();

  private presence: UserPresence[] = [];

  /** Brings each open list of who is there up to date. */
  private readonly presences: (() => void)[] = [];
  private readonly namedPresence: { users: string[]; fixture: KeyedFixture<'presence'> }[] = [];

  /** By room: whom its messages are held for, as their identity was replaced. */
  private readonly replaced = new Map<string, string[]>();

  private readonly heldHistory: Array<[roomId: string, userId: string]> = [];

  /** The rooms muted by the account's push rules. */
  private readonly muted = new Set<string>();

  /** The profiles the homeserver has, for those that are more than a name. */
  private readonly levelsThere = new Map<string, JsonValue>();

  private readonly profiles = new Map<string, JsonValue>();

  /** With which code the homeserver refuses to keep a change of a profile. */
  private profileRefusal?: string;

  private uploads = 0;

  /** Whom the account verified, or who has no encryption. */
  private readonly vouched = new Map<string, UserVerification>();

  /** The users on the account's ignored list. */
  private readonly ignored = new Set<string>();

  /** The homeserver's list of notifications, page by page; none where it keeps no list. */
  private notified: Notified[][] | undefined = [];

  /** What only this device's own rules count. */
  private notifiedHere: Notified[] = [];

  /** The account's rooms each user is banned from. */
  private readonly bans = new Map<string, string[]>();

  /** Who has not been looked up yet, and how to tell of them. */
  private readonly unknownUsers = new Map<string, () => void>();

  /** Commands whose answers wait for the suite. */
  private otherRooms: KeyedFixture<'rooms'> | undefined;

  private readonly held = new Map<string, Deferred<void>>();

  /** Rooms whose details wait for the suite. */
  private readonly heldRooms = new Set<string>();
  private heldTimelines?: OpenTimeline[];

  /** Whether what loading more brings waits for `bringLoaded`. */
  private loadedLate = false;
  /** Rooms whose start is told only once more is asked for than there is. */
  private startUntold = new Set<string>();

  /** Of the messages around a linked one, how many this device has (`knowsAround`). */
  private around = AROUND;

  /** Whether edits are taken to go out later (`queueEdits`). */
  private editsQueued = false;

  /** Changes of memberships that are not told yet (`lateMembers`). */
  private untold?: (() => void)[];

  private readonly lateRows = new Map<string, number | null>();

  private threadPage?: number;

  private readonly pauses = new Map<CommandName, number>();

  /** More of what the homeserver sent, by event (`setRaw`). */
  private readonly rawFields = new Map<string, Record<string, JsonValue>>();

  /** Commands refused until the suite says otherwise, with the error. */
  private readonly refused = new Map<string, Refusal>();

  /** What the homeserver says of the pages that links lead to, by address. */
  private readonly previews = new Map<string, Deferred<JsonValue>>();

  /** Why no thread can be opened now. */
  private threadsRefused?: BackendError;

  private readonly created = new Map<string, number>();

  private readonly summaries = new Map<string, SummaryThere>();

  /** Commands whose next runs fail, one after the other, with these errors. */
  private readonly failing = new Map<string, Failure[]>();

  /** Whether a chat made is not in the account's list of direct chats yet. */
  private listLags = false;

  /** Whether a room made does not come to the list by itself. */
  private roomsLag = false;

  /** Rooms the homeserver has the account in that its list has not brought yet. */
  private coming: string[] = [];

  /** Whom the homeserver finds beside those the rooms name. */
  private directory: Record<string, string> = {};

  /** The rooms and spaces of the other accounts on this device. */
  private readonly others = new Map<string, OtherLists>();

  private nextId = 1;

  constructor(start: WorldStart = {}) {
    this.start = start;
    this.fill();
    this.roomList = this.backend.keyed(
      'rooms',
      {},
      Array.from(this.rooms.values(), ({ summary }) => summary)
    );
    this.spaces = this.backend.keyed('spaces', {}, this.spaceNodes());
    this.typingRooms = this.backend.keyed('typingRooms', {}, []);
    this.streams();
    this.commands();
  }

  // --- The world itself ---------------------------------------------------

  private add({ summary, details = {}, members, events = [], loaded }: RoomFields) {
    const people = members ?? [
      person(ME, { powerLevel: 50 }),
      person(ADA, { powerLevel: 100 }),
      person(BRAM),
      person(CLEO),
    ];
    const newest = events[events.length - 1];
    const full = roomSummary({
      joinedCount: people.filter(({ membership }) => membership === 'joined').length,
      recencyTs: newest?.ts ?? this.now - 30 * DAY,
      joinRule: 'invite',
      ...(newest ? { latest: summaryOf(newest) } : {}),
      ...summary,
    });
    const { summary: unused, ...rest } = roomDetails(full, {
      creators: [ADA],
      powerLevels: POWER_LEVELS,
      ownPowerLevel: people.find(({ userId }) => userId === ME)?.powerLevel ?? 0,
      ...(newest?.eventId ? { fullyReadEventId: newest.eventId } : {}),
      ...details,
    });
    this.rooms.set(full.roomId, {
      summary: full,
      details: rest,
      members: people,
      events,
      loaded: loaded ?? events.length,
      state: {},
      typing: [],
      reasons: {},
    });
  }

  private fill() {
    const today = new Date(this.now);
    today.setHours(0, 0, 0, 0);
    const at = (days: number, hours: number, minutes = 0) =>
      today.getTime() + days * DAY + hours * HOUR + minutes * MINUTE;

    const order = fullEvent({
      id: '$order',
      sender: ME,
      text: 'I can order the planks',
      ts: at(-1, 13),
    });
    this.add({
      summary: {
        roomId: '!harbor:example.org',
        name: 'Harbor Plans',
        topic: 'Repairs before the summer season',
        canonicalAlias: '#harbor:example.org',
      },
      members: [
        person(ME, { powerLevel: 50 }),
        person(ADA, { powerLevel: 100 }),
        person(BRAM),
        person(CLEO),
        person(DOV),
        person(EDDA, { membership: 'invited' }),
      ],
      events: [
        fullEvent({ id: '$survey', sender: ADA, text: 'The dock survey is back', ts: at(-3, 10) }),
        fullEvent({ id: '$planks', sender: BRAM, text: 'Two berths need planks', ts: at(-1, 9) }),
        fullEvent({ id: '$third', sender: BRAM, text: 'The third one is fine', ts: at(-1, 9, 1) }),
        order,
        fullEvent({
          id: '$thanks',
          sender: CLEO,
          text: 'That would help a lot',
          ts: at(0, 9),
          inReplyTo: { eventId: '$order', event: { t: 'ready', event: summaryOf(order) } },
        }),
        fullEvent({
          id: '$tides',
          sender: ADA,
          text: 'High tide is at noon',
          ts: at(0, 10),
          reactions: [
            {
              key: '👍',
              senders: [
                { userId: BRAM, ts: at(0, 10, 1), pending: false },
                { userId: CLEO, ts: at(0, 10, 2), pending: false },
              ],
            },
          ],
        }),
        fullEvent({ id: '$pier', sender: ME, text: 'See you at the pier', ts: at(0, 11) }),
      ],
    });

    this.add({
      summary: {
        roomId: '!garden:example.org',
        name: 'Garden Club',
        unread: unreadOf({ messages: 2 }),
      },
      details: { fullyReadEventId: '$seeds' },
      events: [
        fullEvent({ id: '$seeds', sender: CLEO, text: 'The seeds arrived', ts: at(-1, 12) }),
        fullEvent({ id: '$beans', sender: CLEO, text: 'Beans go in first', ts: at(0, 8) }),
        fullEvent({ id: '$rain', sender: BRAM, text: 'Rain is due tonight', ts: at(0, 8, 30) }),
      ],
    });

    this.add({
      summary: {
        roomId: '!ledger:example.org',
        name: 'Ledger',
        unread: unreadOf({ messages: 4, mentions: 1 }),
      },
      details: { fullyReadEventId: '$sums' },
      events: [
        fullEvent({ id: '$sums', sender: ADA, text: 'The sums add up', ts: at(-1, 7) }),
        fullEvent({ id: '$fees', sender: ADA, text: 'Fees are due', ts: at(-1, 7, 10) }),
        fullEvent({ id: '$fund', sender: ADA, text: 'The fund is open', ts: at(-1, 7, 20) }),
        fullEvent({ id: '$audit', sender: BRAM, text: 'The audit is done', ts: at(-1, 7, 30) }),
        fullEvent({
          id: '$sign',
          sender: ADA,
          text: 'Robin Vale, please sign',
          ts: at(-1, 7, 40),
          highlighted: true,
        }),
      ],
    });

    // Long enough to page through; its live timeline starts with the newest.
    this.add({
      summary: { roomId: '!trail:example.org', name: 'Trail Notes' },
      loaded: 60,
      events: Array.from({ length: 260 }, (_, index) =>
        fullEvent({
          id: `$note-${index + 1}`,
          sender: [ADA, BRAM, CLEO][index % 3],
          text: `Trail note ${index + 1}`,
          ts: at(-1, 12) - (260 - index) * HOUR,
        })
      ),
    });

    this.add({
      summary: { roomId: '!attic:example.org', name: 'Attic' },
      events: [
        fullEvent({ id: '$boxes', sender: DOV, text: 'Boxes are upstairs', ts: at(-2, 12) }),
      ],
    });

    // A room to read only: the account may not post here.
    this.add({
      summary: { roomId: '!notices:example.org', name: 'Notices' },
      details: {
        powerLevels: { ...POWER_LEVELS, users: { [ADA]: 100 }, events_default: 50, invite: 50 },
        ownPowerLevel: 0,
      },
      members: [person(ME), person(ADA, { powerLevel: 100 })],
      events: [
        fullEvent({ id: '$notice', sender: ADA, text: 'Gates close at six', ts: at(-4, 9) }),
      ],
    });

    this.add({
      summary: {
        roomId: '!ada:example.org',
        name: 'Ada Quill',
        isDirect: true,
        directTargets: [ADA],
        dmPartner: ADA,
      },
      members: [person(ME, { powerLevel: 100 }), person(ADA, { powerLevel: 100 })],
      events: [fullEvent({ id: '$hello', sender: ADA, text: 'Hello Robin', ts: at(-1, 18) })],
    });
    this.add({
      summary: {
        roomId: '!dov:example.org',
        name: 'Dov Ashby',
        isDirect: true,
        directTargets: [DOV],
        dmPartner: DOV,
      },
      members: [person(ME, { powerLevel: 100 }), person(DOV, { powerLevel: 100 })],
      events: [fullEvent({ id: '$lamp', sender: DOV, text: 'The lamp works', ts: at(-2, 18) })],
    });

    this.add({
      summary: { roomId: '!guild:example.org', name: 'Makers Guild', isSpace: true },
    });
    this.add({
      summary: { roomId: '!crafts:example.org', name: 'Crafts', isSpace: true },
    });
    this.add({
      summary: { roomId: '!looms:example.org', name: 'Looms' },
      events: [fullEvent({ id: '$warp', sender: EDDA, text: 'The warp is set', ts: at(-1, 6) })],
    });
    this.add({
      summary: { roomId: '!kilns:example.org', name: 'Kilns' },
      events: [fullEvent({ id: '$fire', sender: EDDA, text: 'Firing on Friday', ts: at(-1, 5) })],
    });
  }

  private spaceNodes(): SpaceNode[] {
    const child = (roomId: string, order: string) => ({
      roomId,
      via: ['example.org'],
      order,
      suggested: false,
      ts: this.now - 90 * DAY,
    });
    return [
      {
        roomId: '!guild:example.org',
        children: [child('!looms:example.org', 'a'), child('!crafts:example.org', 'b')],
      },
      { roomId: '!crafts:example.org', children: [child('!kilns:example.org', 'a')] },
    ];
  }

  // --- Streams --------------------------------------------------------------

  private room(roomId: string): RoomWorld {
    const room = this.rooms.get(roomId);
    if (!room) throw new Error(`No room ${roomId} in this world`);
    return room;
  }

  private session(userId: string): Session {
    return {
      userId,
      deviceId: 'MOCKDEVICE',
      homeserver:
        (typeof window === 'undefined' ? undefined : window.worldStart)?.homeserver ??
        'https://matrix.example.org',
      sync: 'running',
      refused: false,
      roomListLoaded: true,
      roomCount: userId === ME ? this.rooms.size : 0,
      recovery: 'enabled',
      verified: true,
      verificationError: false,
      verificationChecking: false,
      identityReplaced: false,
      identityDamaged: false,
      identityMissing: false,
    };
  }

  private streams() {
    const { backend } = this;
    const accounts = backend.fixture('accounts', {}, null);
    if (accounts) accounts.upsert({ ...accounts.all()[0], signIn: 'sign-in-1' });
    const { otherAccount: other, ownPicture } = this.start;
    if (accounts && ownPicture) accounts.upsert({ ...accounts.all()[0], avatarUrl: ownPicture });
    this.verification = this.ownStreams(ME, this.rooms.size);
    this.searchIndex = backend.fixture('searchIndex', {});
    if (other) this.addAccount({ account: other.userId, displayName: other.displayName });
    if (this.start.secondAccount && accounts) {
      accounts.upsert({
        ...accounts.all()[0],
        account: ALSO_ME,
        userId: ALSO_ME,
        displayName: 'Wren Vale',
        slot: 'slot-2',
        signIn: 'sign-in-2',
        deviceId: 'OTHERMOCK',
        order: 1,
      });
      const other = { ...this.session(ALSO_ME), deviceId: 'OTHERMOCK', roomCount: this.rooms.size };
      backend.value('session', {}, other, ALSO_ME);
      backend.mirror(ALSO_ME);
    }
    backend.onStream('room', ({ roomId }) => {
      const room = this.rooms.get(roomId);
      if (!room) return undefined;
      const fixture = new ValueFixture<'room'>(backend, this.detailsOf(room));
      if (this.heldRooms.has(roomId)) fixture.gap();
      return fixture;
    });
    backend.onStream('members', ({ roomId }) => {
      const room = this.rooms.get(roomId);
      return room && new KeyedFixture<'members'>(backend, 'userId', room.members);
    });
    backend.onStream('timeline', (params) => {
      const room = this.rooms.get(params.roomId);
      if (!room) return undefined;
      const open: OpenTimeline = { params, fixture: new ListFixture<'timeline'>(backend, []) };
      if (params.focus.t === 'thread') open.loaded = this.threadPage;
      if (params.focus.t === 'event') {
        const { eventId } = params.focus;
        const index = room.events.findIndex((event) => event.eventId === eventId);
        if (index < 0) {
          const refusal = backendError('matrix', 'Event not found.', {
            errcode: 'M_NOT_FOUND',
            status: 404,
          });
          if (this.heldTimelines) {
            open.fixture.wait();
            this.heldTimelines.push({ ...open, refusal });
          } else open.fixture.refusal = refusal;
          return open.fixture;
        }
        open.from = Math.max(0, index - this.around);
        open.behind = Math.max(0, room.events.length - 1 - index - this.around);
      }
      open.fixture = new ListFixture<'timeline'>(backend, this.itemsOf(open));
      if (params.focus.t === 'thread') open.fixture.refusal = this.threadsRefused;
      if (this.heldTimelines) {
        open.fixture.wait();
        this.heldTimelines.push(open);
      }
      this.timelines.push(open);
      return open.fixture;
    });
    backend.onStream('roomState', ({ roomId, type }) => {
      const room = this.rooms.get(roomId);
      return room && new KeyedFixture<'roomState'>(backend, 'stateKey', room.state[type] ?? []);
    });
    backend.onStream(
      'typing',
      ({ roomId }) => new ValueFixture<'typing'>(backend, this.rooms.get(roomId)?.typing ?? [])
    );
    backend.onStream('eventChanges', ({ roomId }) => this.changesOf(roomId));
    backend.onStream('mentionRecency', () => new ValueFixture<'mentionRecency'>(backend, []));
    backend.onStream('threads', ({ roomId }) => {
      const fixture = new KeyedFixture<'threads'>(backend, 'rootId', this.threadsOf(roomId));
      this.threads.set(roomId, fixture);
      return fixture;
    });
    backend.onStream('userRooms', ({ userId }) => {
      const fixture = new ValueFixture<'userRooms'>(backend, this.roomsWith(userId));
      if (this.unknownUsers.has(userId)) {
        fixture.wait();
        this.unknownUsers.set(userId, () => fixture.resume());
      }
      return fixture;
    });
    backend.onStream('presence', ({ roomId, users }) => {
      const read = () => {
        const asked = users ?? this.rooms.get(roomId ?? '')?.members.map(({ userId }) => userId);
        return this.presence.filter(({ userId }) => asked?.includes(userId));
      };
      const fixture = new KeyedFixture<'presence'>(backend, 'userId', read());
      this.presences.push(() => fixture.reset(read()));
      if (users) this.namedPresence.push({ users, fixture });
      return fixture;
    });
    backend.onStream('readers', ({ roomId, eventId }) => {
      const event = this.rooms.get(roomId)?.events.find((one) => one.eventId === eventId);
      return new ValueFixture<'readers'>(
        backend,
        (event?.receipts ?? []).map(({ userId }) => userId)
      );
    });
    backend.onStream(
      'userVerification',
      ({ userId }) => new ValueFixture<'userVerification'>(backend, this.vouchOf(userId))
    );
    backend.onStream(
      'replacedPeople',
      ({ roomId }) => new ValueFixture<'replacedPeople'>(backend, this.replaced.get(roomId) ?? [])
    );
    backend.onStream(
      'heldHistory',
      ({ roomId }) => new ValueFixture<'heldHistory'>(backend, this.waitingIn(roomId))
    );
    backend.onStream('accountData', () => new ValueFixture<'accountData'>(backend, null));
  }

  private vouchOf(userId: string): UserVerification {
    return this.vouched.get(userId) ?? { hasIdentity: true, verified: false };
  }

  /** The streams an account has one of, each with nothing going on. */
  private ownStreams(account: string, roomCount: number): ValueFixture<'verification'> {
    const { backend } = this;
    backend.value('session', {}, { ...this.session(account), roomCount }, account);
    backend.value('notifications', {}, null, account);
    backend.value('readElsewhere', {}, null, account);
    backend.value('incomingCalls', {}, [], account);
    backend.value(
      'ownPresence',
      {},
      { presence: 'online', disabled: false, untold: false },
      account
    );
    backend.value('recentEmoji', {}, { reaction: [], message: [] }, account);
    backend.value('devices', {}, { devices: [], status: 'ready' }, account);
    backend.value(
      'keyBackup',
      {},
      {
        state: 'enabled',
        waiting: 0,
        uploadFailed: false,
        restored: true,
        recovering: false,
        restoreFailed: false,
      },
      account
    );
    backend.value(
      'searchIndex',
      {},
      {
        enabled: false,
        settled: true,
        roomsKnown: true,
        rooms: [],
        stamp: { revision: 1, session: 'index-1' },
        withheld: 0,
      },
      account
    );
    return backend.value('verification', {}, null, account);
  }

  private changesOf(roomId: string): ValueFixture<'eventChanges'> {
    const known = this.changes.get(roomId);
    if (known) return known;
    const none = { seq: 0, recent: [], missed: 0 };
    const fixture = new ValueFixture<'eventChanges'>(this.backend, none);
    this.changes.set(roomId, fixture);
    return fixture;
  }

  /** Tells that a message reads differently now. */
  private changed(roomId: string, eventId: string) {
    const fixture = this.changesOf(roomId);
    const { seq, recent, missed } = fixture.get();
    const next = { seq: seq + 1, eventId };
    fixture.set({ seq: next.seq, recent: [...recent, next].slice(-64), missed });
  }

  private detailsOf({ summary, details }: RoomWorld): RoomDetails {
    return { summary, ...details };
  }

  /** A room's threads that are listed so far, the one written in last first. */
  private threadsOf(roomId: string): RoomThread[] {
    const known = this.threadFields.get(roomId);
    return this.allThreads(roomId)
      .slice(0, this.threadPages.get(roomId)?.listed)
      .map((thread) => ({ ...thread, ...known?.get(thread.rootId) }));
  }

  private allThreads(roomId: string): RoomThread[] {
    const events = this.rooms.get(roomId)?.events ?? [];
    const latest = new Map<string, EventItem>();
    events.forEach((event) => {
      if (event.threadRoot !== undefined) latest.set(event.threadRoot, event);
    });
    return Array.from(latest, ([rootId, event]) => {
      const root = events.find(({ eventId }) => eventId === rootId);
      return {
        rootId,
        ...(root ? { root: summaryOf(root) } : {}),
        latest: summaryOf(event),
        ts: event.ts,
        unread: { messages: 0, notifications: 0, mentions: 0 },
      };
    }).sort((a, b) => b.ts - a.ts);
  }

  /** What a timeline holds now: its events, and the lines between them. */
  private itemsOf({ params, from, behind, loaded: some }: OpenTimeline): TimelineItem[] {
    const { events, loaded, details } = this.room(params.roomId);
    const { focus } = params;
    if (focus.t === 'pinned') {
      return details.pinnedEventIds.flatMap((id) => {
        const event = events.find(({ eventId }) => eventId === id);
        return event ? [{ kind: 'event' as const, ...clone(event) }] : [];
      });
    }
    let shown = events;
    let start = true;
    if (focus.t === 'thread') {
      shown = events.filter(
        (event) => event.eventId === focus.rootId || event.threadRoot === focus.rootId
      );
      if (some !== undefined && some < shown.length) {
        start = false;
        shown = shown.slice(-some);
      }
    } else {
      const first = focus.t === 'event' ? from ?? 0 : Math.max(0, events.length - loaded);
      const end = focus.t === 'event' ? events.length - (behind ?? 0) : events.length;
      start = first === 0 && !(focus.t === 'live' && this.startUntold.has(params.roomId));
      shown = events
        .slice(first, end)
        .filter(
          ({ threadRoot, eventId }) =>
            threadRoot === undefined || (focus.t === 'event' && eventId === focus.eventId)
        );
    }
    const items: TimelineItem[] = [];
    if (start) items.push({ kind: 'virtual', id: 'start', v: { t: 'timelineStart' } });
    let day: string | undefined;
    shown.forEach((event, index) => {
      if (day !== dayOf(event.ts)) {
        day = dayOf(event.ts);
        items.push({ kind: 'virtual', id: `day ${day}`, v: { t: 'dateDivider', ts: event.ts } });
      }
      items.push({ kind: 'event', ...clone(event) });
      if (event.eventId === details.fullyReadEventId && index < shown.length - 1) {
        items.push({ kind: 'virtual', id: `read ${event.id}`, v: { t: 'readMarker' } });
      }
    });
    return items;
  }

  /** Brings the open timelines of a room up to date, change by change. */
  private refresh(roomId: string) {
    const lateness = this.lateRows.get(roomId);
    if (lateness === undefined) this.showRows(roomId);
    else if (lateness !== null) setTimeout(() => this.showRows(roomId), lateness);
  }

  private showRows(roomId: string) {
    this.threads.get(roomId)?.reset(this.threadsOf(roomId));
    this.timelines
      .filter(({ params }) => params.roomId === roomId)
      .forEach((open) => {
        const next = this.itemsOf(open);
        const held = open.fixture.items();
        const wanted = new Set(next.map(({ id }) => id));
        const ops: ListOp<TimelineItem>[] = [];
        for (let index = held.length - 1; index >= 0; index -= 1) {
          if (!wanted.has(held[index].id)) {
            ops.push({ op: 'remove', index });
            held.splice(index, 1);
          }
        }
        next.forEach((value, index) => {
          if (held[index]?.id !== value.id) {
            ops.push({ op: 'insert', index, value });
            held.splice(index, 0, value);
          } else if (!same(held[index], value)) {
            ops.push({ op: 'set', index, value });
          }
        });
        if (ops.length > 0) open.fixture.apply(...ops);
      });
  }

  private publishRoom(roomId: string) {
    const room = this.room(roomId);
    const owner = this.ownerOf(roomId);
    this.listOf(owner).upsert(room.summary);
    this.backend.fixture('room', { roomId }, owner)?.set(this.detailsOf(room));
  }

  /** The account a room is listed for. */
  private ownerOf(roomId: string): string {
    return (
      Array.from(this.others).find(([, { rooms }]) => rooms.get(roomId) !== undefined)?.[0] ?? ME
    );
  }

  private listOf(account: string): KeyedFixture<'rooms'> {
    return this.others.get(account)?.rooms ?? this.roomList;
  }

  // --- Commands -------------------------------------------------------------

  /** Waits while the suite holds a command, and fails if it refuses it. */
  private async letThrough(method: CommandName) {
    await this.held.get(method)?.promise;
    const failure = this.failing.get(method)?.shift();
    if (failure) {
      const { message, errcode = 'M_UNKNOWN', retryAfterMs } = failure;
      throw backendError('matrix', message, { errcode, status: 400, retryAfterMs });
    }
    const refusal = this.refused.get(method);
    if (refusal === undefined) return;
    if (refusal.once) this.refused.delete(method);
    throw backendError(refusal.code, refusal.message, refusal.matrix);
  }

  /** Answers a command as `handler` does, unless the suite holds or refuses it. */
  private on<M extends CommandName>(method: M, handler: CommandHandler<M>) {
    this.backend.handle(method, async (params, account, id) => {
      await this.letThrough(method);
      const pause = this.pauses.get(method);
      if (pause)
        await new Promise((resolve) => {
          setTimeout(resolve, pause);
        });
      return handler(params, account, id);
    });
  }

  private find(roomId: string, itemId: string): EventItem {
    const event = this.room(roomId).events.find(({ id }) => id === itemId);
    if (!event) throw backendError('not_found', `No event ${itemId}`);
    return event;
  }

  /** An event as the homeserver serves it. */
  private raw(roomId: string, eventId: string): JsonValue {
    const event = this.find(roomId, eventId);
    return {
      ...this.rawFields.get(eventId),
      event_id: eventId,
      room_id: roomId,
      sender: event.sender,
      origin_server_ts: event.ts,
      type: 'm.room.message',
      content: event.body.t === 'message' ? event.body.content : {},
    };
  }

  /** What the homeserver sent of an event beside that. */
  setRaw(eventId: string, fields: Record<string, JsonValue>) {
    this.rawFields.set(eventId, fields);
  }

  /** A space and the rooms in it, as the homeserver tells of them. */
  private hierarchy(spaceId: string): JsonValue {
    const children = this.spaces.all().find(({ roomId }) => roomId === spaceId)?.children ?? [];
    return {
      rooms: [spaceId, ...children.map(({ roomId }) => roomId)].map((roomId) => {
        const { summary } = this.room(roomId);
        return {
          room_id: roomId,
          name: summary.name,
          num_joined_members: summary.joinedCount,
          join_rule: 'invite',
          guest_can_join: false,
          world_readable: false,
          children_state: [],
          ...(summary.isSpace ? { room_type: 'm.space' } : {}),
        };
      }),
    };
  }

  /** The homeserver's search for words in the rooms the filter names. */
  /** The messages of these rooms that have these words, the newest of each room first. */
  private said(rooms: string[], words: string): JsonValue[] {
    return rooms.flatMap((roomId) =>
      this.room(roomId)
        .events.filter(({ body: said }) => {
          const { body: text = '' } =
            said.t === 'message' ? (said.content as { body?: string }) : {};
          return text.toLowerCase().includes(words.toLowerCase());
        })
        .reverse()
        .map(({ id }) => this.raw(roomId, id))
    );
  }

  private async searchReleased(index: boolean): Promise<void> {
    const held = this.heldSearches;
    if (!held) return;
    await new Promise<void>((resolve) => {
      held.push({ index, release: resolve });
    });
  }

  /** What this device's index finds: page by page what the suite gave it, else in one page. */
  private async searchIndexed(
    rooms: string[],
    words: string,
    cursor?: string
  ): Promise<SearchPage> {
    await this.searchReleased(true);
    const { stamp } = this.searchIndex!.get();
    if (this.findings) {
      const page = Number(cursor ?? 0);
      const next = page + 1 < this.findings.length ? String(page + 1) : undefined;
      return { results: this.findings[page], next, stamp };
    }
    return {
      results: this.said(rooms, words).map((event) => ({ event, reactions: [] })),
      stamp,
    };
  }

  private async search(body: JsonValue | undefined): Promise<JsonValue> {
    await this.searchReleased(false);
    const { search_term: term, filter } = (
      body as {
        search_categories: { room_events: { search_term: string; filter: { rooms: string[] } } };
      }
    ).search_categories.room_events;
    const results = this.said(filter.rooms, term).map((result) => ({ rank: 1, result }));
    return {
      search_categories: {
        room_events: { count: results.length, results, highlights: [term] },
      },
    };
  }

  /** Whether the account has not read a message, going by the room's own count. */
  private isUnread(roomId: string, eventId: string): boolean {
    const room = this.rooms.get(roomId);
    if (!room) return false;
    const { events, details } = room;
    const at = events.findIndex((event) => event.eventId === eventId);
    if (at < 0 || events[at].body.t === 'redacted') return false;
    return at > events.findIndex((event) => event.eventId === details.fullyReadEventId);
  }

  private listing({ roomId, id, read, highlight }: Notified): ListedNotification {
    const event = this.find(roomId, id);
    return {
      roomId,
      read: read ?? !this.isUnread(roomId, id),
      ts: event.ts,
      highlight: highlight ?? event.highlighted,
      event: this.raw(roomId, id),
      senderName: event.senderProfile?.displayName,
    };
  }

  /** The homeserver's search for people by name or address. */
  private people(body: JsonValue | undefined): JsonValue {
    const { search_term: term } = body as { search_term: string };
    return {
      limited: false,
      results: Object.entries(this.directory)
        .filter((words) => words.some((word) => word.toLowerCase().includes(term.toLowerCase())))
        .map(([userId, name]) => ({ user_id: userId, display_name: name })),
    };
  }

  /** Counts a vote of the account's in a poll, or ends the poll. */
  private actOnPoll(roomId: string, eventType: string, content: Record<string, JsonValue>) {
    const pollId = (content['m.relates_to'] as { event_id: string }).event_id;
    const event = this.find(roomId, pollId);
    if (event.body.t !== 'poll') throw backendError('not_found', 'No such poll');
    const { poll } = event.body;
    if (eventType === `${POLL}.end`) {
      this.patch(roomId, pollId, {
        body: { ...event.body, poll: { ...poll, endTs: this.now, endedBy: ME } },
      });
      return;
    }
    const { answers } = content[eventType] as { answers: string[] };
    const votes = poll.answers.map(({ id }) => {
      const others = (poll.votes.find(({ answerId }) => answerId === id)?.voters ?? []).filter(
        (voter) => voter !== ME
      );
      const voters = answers.includes(id) ? [...others, ME] : others;
      return { answerId: id, count: voters.length, voters };
    });
    this.patch(roomId, pollId, {
      body: {
        ...event.body,
        poll: {
          ...poll,
          votes,
          ownAnswers: answers,
          voterCount: new Set(votes.flatMap(({ voters }) => voters)).size,
        },
      },
    });
  }

  private roomsWith(userId: string): UserRooms {
    return {
      shared: Array.from(this.rooms.values())
        .filter(({ summary }) => summary.membership === 'joined')
        .filter(({ members }) => members.some((one) => one.userId === userId))
        .map(({ summary }) => summary.roomId),
      bannedIn: this.bans.get(userId) ?? [],
    };
  }

  private commands() {
    const done = () => null;
    this.on('accounts.setActive', done);

    this.on('timeline.paginate', ({ roomId, focus, dir, count }) => {
      const room = this.room(roomId);
      if (focus.t === 'live' && dir === 'back') {
        if (room.loaded === room.events.length) this.startUntold.delete(roomId);
        room.loaded = Math.min(room.events.length, room.loaded + count);
        this.refresh(roomId);
        return {
          reachedEnd: room.loaded === room.events.length && !this.startUntold.has(roomId),
        };
      }
      const open = this.timelines.find(
        ({ params }) => params.roomId === roomId && same(params.focus, focus)
      );
      if (focus.t === 'thread' && open?.loaded !== undefined) {
        const { rootId } = focus;
        const all = room.events.filter(
          (event) => event.eventId === rootId || event.threadRoot === rootId
        ).length;
        open.loaded = Math.min(all, open.loaded + (this.threadPage ?? count));
        this.refresh(roomId);
        return { reachedEnd: open.loaded === all };
      }
      if (focus.t !== 'event' || !open) return { reachedEnd: true };
      if (dir === 'back') open.from = Math.max(0, (open.from ?? 0) - count);
      else open.behind = Math.max(0, (open.behind ?? 0) - count);
      if (!this.loadedLate) this.refresh(roomId);
      return { reachedEnd: (dir === 'back' ? open.from : open.behind) === 0 };
    });

    this.on('timeline.send', ({ roomId, focus, content, eventType, replyTo, txnId }) => {
      if (eventType?.startsWith(POLL)) {
        this.actOnPoll(roomId, eventType, content as Record<string, JsonValue>);
        return { txnId: txnId ?? 'poll', already: false };
      }
      const txn = txnId ?? `txn-${this.nextId}`;
      const eventId = `$sent-${this.nextId}`;
      this.nextId += 1;
      const target = this.room(roomId).events.find((event) => event.eventId === replyTo);
      this.push(roomId, {
        id: txn,
        eventId: undefined,
        txnId: txn,
        sender: ME,
        ts: Date.now(),
        body: { t: 'message', eventType: eventType ?? 'm.room.message', content },
        sendState: { t: 'pending', since: Date.now() },
        ...(replyTo && target
          ? { inReplyTo: { eventId: replyTo, event: { t: 'ready', event: summaryOf(target) } } }
          : {}),
        ...(focus.t === 'thread' ? { threadRoot: focus.rootId } : {}),
      });
      const userIds = this.replaced.get(roomId) ?? [];
      setTimeout(
        () =>
          this.patch(
            roomId,
            txn,
            userIds.length > 0
              ? {
                  sendState: { t: 'failed', reason: { t: 'identityReplaced', userIds }, error: '' },
                }
              : { eventId, sendState: { t: 'sent' } }
          ),
        0
      );
      return { txnId: txn, already: false };
    });

    this.on('timeline.sendAttachment', async (params, account) => {
      const { roomId, focus, filename, mimeType, content, thumbnail, replyTo, txnId } = params;
      const file = this.backend.staged.get(params.file.id);
      const picture = thumbnail && this.backend.staged.get(thumbnail.file.id);
      if (!file || (thumbnail && !picture)) throw backendError('bad_request', 'No such file');
      const txn = txnId ?? `txn-${this.nextId}`;
      const eventId = `$sent-${this.nextId}`;
      this.nextId += 1;
      this.takenSums[filename] = await sha256(file);
      this.taken.push({
        account,
        roomId,
        ...(focus.t === 'thread' ? { threadRoot: focus.rootId } : {}),
        filename,
        mimeType,
        size: file.size,
        text: await file.slice(0, 80).text(),
        content,
        replyTo,
        ...(thumbnail && picture
          ? {
              thumbnail: {
                mimeType: thumbnail.mimeType,
                width: thumbnail.width,
                height: thumbnail.height,
                size: picture.size,
              },
            }
          : {}),
        txnId,
        direct: params.direct !== undefined,
      });
      // In the timeline every file is a plain one: no picture is loaded for it.
      const { body = filename } = content as { body?: string };
      this.push(roomId, {
        id: txn,
        eventId,
        txnId: txn,
        sender: ME,
        ts: Date.now(),
        body: {
          t: 'message',
          eventType: 'm.room.message',
          content: { msgtype: 'm.file', filename, body, url: `mxc://example.org/${txn}` },
        },
        sendState: { t: 'sent' },
        ...(focus.t === 'thread' ? { threadRoot: focus.rootId } : {}),
      });
      return { txnId: txn, already: false };
    });
    this.backend.handle('media.cancelUpload', () => {
      // A file on its way up is what the suite holds.
      const upload = this.held.get('timeline.sendAttachment');
      this.held.delete('timeline.sendAttachment');
      upload?.reject(backendError('cancelled', 'The upload was cancelled'));
      return null;
    });

    this.on('timeline.react', ({ roomId, itemId, key, shortcode, join }) => {
      const event = this.find(roomId, itemId);
      const mine = { userId: ME, ts: Date.now(), pending: false };
      const group = event.reactions.find((one) => one.key === key);
      let reactions: ReactionGroup[];
      if (!group) {
        reactions = [...event.reactions, { key, shortcode, senders: [mine] }];
      } else if (!group.senders.some(({ userId }) => userId === ME)) {
        reactions = event.reactions.map((one) =>
          one === group ? { ...one, senders: [...one.senders, mine] } : one
        );
      } else {
        reactions = event.reactions
          .map((one) =>
            one === group
              ? { ...one, senders: one.senders.filter(({ userId }) => userId !== ME) }
              : one
          )
          .filter(({ senders }) => senders.length > 0);
      }
      if (join && !group) throw backendError('not_found', 'The reaction is gone');
      this.patch(roomId, itemId, { reactions });
      return null;
    });

    this.on('timeline.edit', ({ roomId, itemId, content }) => {
      if (this.editsQueued) return {};
      const event = this.find(roomId, itemId);
      const before = event.body.t === 'message' ? [event.body.content] : [];
      this.patch(roomId, itemId, {
        body: { t: 'message', eventType: 'm.room.message', content },
        edited: true,
        previousContents: [...event.previousContents, ...before],
      });
      const eventId = `$edit-${this.nextId}`;
      this.nextId += 1;
      return { eventId };
    });
    this.on('timeline.cancelEdit', done);

    this.on('timeline.redact', ({ roomId, itemId, reason }) => {
      this.patch(roomId, itemId, {
        body: { t: 'redacted', reason },
        reactions: [],
        editable: false,
        canReply: false,
      });
      return null;
    });

    this.on('room.shareHistory', ({ roomId, userId }) => {
      const share: HistoryShare = this.anywhereReplaced(userId)
        ? { t: 'identityReplaced' }
        : { t: 'sent', devices: 2 };
      return share;
    });
    this.on('user.giveUpVerification', ({ userIds }) => {
      [...this.replaced].forEach(([roomId, all]) =>
        this.setReplaced(
          roomId,
          all.filter((userId) => !userIds.includes(userId))
        )
      );
      return null;
    });
    this.on('timeline.retry', ({ roomId, itemId }) => {
      this.patch(roomId, itemId, { eventId: `$retried-${itemId}`, sendState: { t: 'sent' } });
      return null;
    });
    this.on('timeline.cancel', ({ roomId, itemId }) => {
      if (this.find(roomId, itemId).eventId) return { cancelled: false };
      this.remove(roomId, itemId);
      return { cancelled: true };
    });
    this.on('timeline.fillGap', ({ roomId, eventId, after }) => {
      this.patch(roomId, eventId, after ? { gapAfter: undefined } : { gapBefore: undefined });
      return { closed: true };
    });

    this.on('timeline.markRead', ({ roomId, upTo }) => {
      this.read(roomId, upTo);
      return null;
    });
    this.on('room.markRead', ({ roomId }) => {
      this.read(roomId);
      return null;
    });
    this.on('rooms.markRead', ({ roomIds }) => {
      roomIds.forEach((roomId) => this.read(roomId));
      return [];
    });

    this.on('event.item', ({ roomId, eventId }) => this.find(roomId, eventId));
    this.on('event.raw', ({ roomId, eventId }) => this.raw(roomId, eventId));

    this.on('room.eventAt', ({ roomId, ts }) => {
      const found = this.room(roomId).events.find((event) => event.ts >= ts);
      if (!found?.eventId) throw backendError('not_found', 'No event then');
      return { eventId: found.eventId };
    });
    // Shown at once, and taken back when the homeserver refuses.
    this.backend.handle('room.setPinned', async ({ roomId, eventId, pinned }) => {
      const before = this.room(roomId).details.pinnedEventIds;
      const others = before.filter((id) => id !== eventId);
      this.change(roomId, {}, { pinnedEventIds: pinned ? [...others, eventId] : others });
      await this.letThrough('room.setPinned').catch((error) => {
        this.change(roomId, {}, { pinnedEventIds: before });
        throw error;
      });
      return null;
    });
    this.on('room.setState', ({ roomId, type, content }) => {
      const eventId = `$state-${this.nextId}`;
      this.nextId += 1;
      if (type === 'm.room.power_levels') this.setPowers(roomId, content);
      return { eventId };
    });
    this.on('room.getState', ({ roomId, type, stateKey }) => {
      const { details, events, members, reasons } = this.room(roomId);
      if (type === 'm.room.power_levels') {
        return [{ type, state_key: '', sender: ADA, content: details.powerLevels }];
      }
      if (type === 'm.room.member') {
        return members
          .filter(({ userId }) => userId === stateKey)
          .map(({ userId, membership, changedBy, membershipTs }) => ({
            type,
            state_key: userId,
            sender: changedBy ?? userId,
            origin_server_ts: membershipTs ?? 0,
            content: { membership, ...(reasons[userId] ? { reason: reasons[userId] } : {}) },
          }));
      }
      if (type !== 'm.room.create') return [];
      const created = this.created.get(roomId) ?? events[0]?.ts;
      return [{ type, state_key: '', sender: ADA, content: {}, origin_server_ts: created }];
    });
    this.on('room.getStates', ({ roomIds }) => roomIds.map((roomId) => ({ roomId, events: [] })));
    this.on('room.via', () => ['example.org']);
    this.on('room.leave', ({ roomId }) => {
      const list = this.listOf(this.ownerOf(roomId));
      this.change(roomId, { membership: 'left' });
      list.remove(roomId);
      return null;
    });
    this.on('room.invite', ({ roomId, userId, reason }) => {
      this.setMembership(roomId, userId, 'invited', ME, reason);
      const done: InviteResult = {};
      if (!this.anywhereReplaced(userId)) return done;
      this.heldHistory.push([roomId, userId]);
      this.setReplaced(roomId, [...(this.replaced.get(roomId) ?? []), userId]);
      done.history = { t: 'identityReplaced' };
      return done;
    });
    this.on('room.create', ({ request }) => {
      const {
        name = '',
        invite = [],
        is_direct: isDirect = false,
        initial_state: state = [],
        creation_content: creation = {},
      } = request as {
        name?: string;
        invite?: string[];
        is_direct?: boolean;
        initial_state?: { type: string }[];
        creation_content?: { type?: string };
      };
      const roomId = `!made-${this.nextId}:example.org`;
      const listed = isDirect && !this.listLags;
      this.nextId += 1;
      if (this.roomsLag) {
        // The homeserver has it, and its levels let everyone call.
        this.levelsThere.set(roomId, { events: { 'org.matrix.msc3401.call.member': 0 } });
        return { roomId };
      }
      this.addRoom({
        roomId,
        name: name || invite.map((userId) => NAMES[userId] ?? userId).join(', '),
        encrypted: state.some(({ type }) => type === 'm.room.encryption'),
        isSpace: creation.type === 'm.space',
        isDirect: listed,
        directTargets: listed ? invite : [],
        ...(listed && invite.length === 1 ? { dmPartner: invite[0] } : {}),
        recencyTs: Date.now(),
      });
      const { members } = this.room(roomId);
      this.setMembers(roomId, [
        ...members.filter(({ userId }) => userId === ME),
        ...invite.map((userId) => person(userId, { membership: 'invited' })),
      ]);
      return { roomId };
    });
    this.on('room.kick', ({ roomId, userId, reason }) => {
      this.setMembership(roomId, userId, 'left', ME, reason);
      return null;
    });
    this.on('room.ban', ({ roomId, userId, reason }) => {
      this.setMembership(roomId, userId, 'banned', ME, reason);
      return null;
    });
    this.on('room.unban', ({ roomId, userId }) => {
      this.setMembership(roomId, userId, 'left', userId);
      return null;
    });
    const ignore = (userIds: string[], on: boolean) => {
      userIds.forEach((userId) => {
        if (on) this.ignored.add(userId);
        else this.ignored.delete(userId);
      });
      const users = Object.fromEntries([...this.ignored].map((userId) => [userId, {}]));
      this.accountData('m.ignored_user_list', { ignored_users: users });
      return null;
    };
    this.on('user.ignore', ({ userIds }) => ignore(userIds, true));
    this.on('user.unignore', ({ userIds }) => ignore(userIds, false));
    this.on('notifications.setBlockedMention', ({ userId, blocked }) => {
      const fixture = this.backend.fixture('blockedMentions', {});
      const others = (fixture?.get().users ?? []).filter((one) => one !== userId);
      fixture?.set({ users: blocked ? [...others, userId] : others });
      return null;
    });
    this.on('verification.requestUser', done);
    this.on('profile.refresh', done);
    // What names the user: a highlight, or their name in the text. Read page
    // by page from the newest event, as the homeserver gives them.
    const mentionsMe = ({ isOwn, highlighted, body }: EventItem, names?: boolean) => {
      if (isOwn || body.t !== 'message') return false;
      const { body: text = '' } = body.content as { body?: string };
      return highlighted || (!!names && /\brobin\b/i.test(text));
    };
    const mentionsIn = (events: EventItem[], names?: boolean) => ({
      found: events
        .flatMap((event) =>
          event.eventId && mentionsMe(event, names)
            ? [{ eventId: event.eventId, ts: event.ts }]
            : []
        )
        .reverse(),
      undecryptable: 0,
      changed: [],
      names: names ? ['Robin Vale', 'robin'] : [],
    });
    this.on('room.mentions', ({ roomId, names, from, until, limit }) => {
      const { events } = this.room(roomId);
      const end = from === undefined ? events.length : Number(from);
      const known = events.findIndex(({ eventId }) => eventId === until) + 1;
      const start = Math.max(0, known, end - limit);
      const page = events.slice(start, end);
      return {
        ...mentionsIn(page, names),
        scanned: page.length,
        newest: page[page.length - 1]?.eventId,
        oldestTs: page[0]?.ts,
        reached: known > 0 && start === known,
        ...(start > 0 && start !== known ? { end: String(start) } : {}),
      };
    });
    this.on('room.mentionsLoaded', ({ roomId, names, limit }) => {
      const { events, loaded } = this.room(roomId);
      const held = events.slice(-Math.min(loaded, limit));
      return { ...mentionsIn(held, names), scanned: 0, reached: false };
    });
    this.on('room.mentionNames', () => ['Robin Vale', 'robin']);
    this.on('user.namesShared', (params) => {
      const members = params.roomId ? this.room(params.roomId).members : [];
      return namesShared(
        params,
        members.filter(({ membership }) => membership === 'joined' || membership === 'invited')
      );
    });
    this.on('room.stopMentions', done);
    this.on('room.mention', ({ roomId, eventId, names }) => {
      const event = this.find(roomId, eventId);
      return {
        ...(mentionsMe(event, names) ? { item: event } : {}),
        stamp: { revision: 1, session: 'index-1' },
        withheld: (this.searchIndex?.get().withheld ?? 0) > 0,
      };
    });
    this.on('user.rooms', ({ userId }) => this.roomsWith(userId));
    this.on('session.anyUnsent', () => false);
    this.on('threads.more', ({ roomId }) => {
      const pages = this.threadPages.get(roomId);
      if (!pages) return { reachedEnd: true };
      pages.listed += pages.page;
      this.threads.get(roomId)?.reset(this.threadsOf(roomId));
      return { reachedEnd: pages.listed >= this.allThreads(roomId).length };
    });
    this.on('call.transports', () => ({ transports: [], livekit: false }));
    this.on('search.setIndexing', done);
    this.on('search.messages', ({ rooms, terms, cursor }) =>
      this.searchIndexed(rooms, terms, cursor)
    );
    this.on('search.message', ({ eventId }) => ({
      hit: this.findings
        ?.flat()
        .find(({ event }) => (event as { event_id: string }).event_id === eventId),
      stamp: this.searchIndex!.get().stamp,
    }));
    this.on('search.suggest', () => ({ items: [], stamp: { revision: 1, session: 'mock' } }));
    this.on('raw.request', async ({ method, path, body, query }) => {
      if (path === '/_matrix/client/v1/media/preview_url') {
        const url = query?.find(([name]) => name === 'url')?.[1] ?? '';
        const known = this.previews.get(url);
        if (known !== undefined) return (await known.promise) ?? null;
      }
      if (method === 'POST' && /\/report(\/|$)/.test(path)) return {};
      if (method === 'POST' && path === '/_matrix/client/v3/search') return this.search(body);
      if (method === 'POST' && path.startsWith('/_matrix/client/v3/publicRooms')) {
        return { chunk: [] };
      }
      const field = /^\/_matrix\/client\/v3\/profile\/([^/]+)\/([^/]+)$/.exec(path);
      if (field && method !== 'GET') {
        const errcode = this.profileRefusal;
        if (errcode) throw backendError('matrix', `Refused: ${errcode}`, { errcode, status: 403 });
        const userId = decodeURIComponent(field[1]);
        const { [field[2]]: before, ...rest } = (this.profiles.get(userId) ?? {
          displayname: NAMES[userId],
        }) as Record<string, JsonValue>;
        this.profiles.set(userId, method === 'PUT' ? { ...rest, ...(body as object) } : rest);
        return {};
      }
      if (method === 'POST' && path === '/_matrix/client/v3/user_directory/search') {
        return this.people(body);
      }
      const levels = /\/rooms\/([^/]+)\/state\/m\.room\.power_levels\/?$/.exec(path);
      if (method === 'PUT' && levels) {
        this.setPowers(decodeURIComponent(levels[1]), body as JsonValue);
        this.nextId += 1;
        return { event_id: `$state-${this.nextId}` };
      }
      if (method !== 'GET') throw this.backend.unsupported(`raw.request ${method} ${path}`);
      if (path === '/_matrix/client/v3/capabilities') {
        return { capabilities: this.start.capabilities ?? {} };
      }
      const profile = /^\/_matrix\/client\/v3\/profile\/([^/]+)$/.exec(path);
      if (profile) {
        const userId = decodeURIComponent(profile[1]);
        const known = this.profiles.get(userId) ?? { displayname: NAMES[userId] };
        if (this.profiles.has(userId) || NAMES[userId]) return known;
        throw backendError('matrix', 'No such user', { errcode: 'M_NOT_FOUND', status: 404 });
      }
      if (path === '/_matrix/client/v1/media/config') {
        const { uploadLimit } = this.start;
        return uploadLimit === undefined ? {} : { 'm.upload.size': uploadLimit };
      }
      if (path === '/_matrix/client/v3/account/3pid') return { threepids: [] };
      if (path.startsWith('/_matrix/client/v3/directory/list/room/')) {
        return { visibility: 'private' };
      }
      if (/\/rooms\/[^/]+\/aliases$/.test(path)) return { aliases: [] };
      if (levels) {
        const roomId = decodeURIComponent(levels[1]);
        return this.levelsThere.get(roomId) ?? this.room(roomId).details.powerLevels;
      }
      if (path === '/_matrix/client/v3/thirdparty/protocols') return {};
      if (path.includes('/media/preview_url')) {
        return {
          'og:title': 'The lighthouse at night',
          'og:description': 'It has been lit every evening since the harbor was built. '.repeat(20),
        };
      }
      if (path === '/_matrix/client/v3/joined_rooms') {
        return {
          joined_rooms: [...this.roomList.all().map(({ roomId }) => roomId), ...this.coming],
        };
      }
      const event = /^\/_matrix\/client\/v3\/rooms\/([^/]+)\/event\/([^/]+)$/.exec(path);
      if (event) return this.raw(decodeURIComponent(event[1]), decodeURIComponent(event[2]));
      const space = /^\/_matrix\/client\/v1\/rooms\/([^/]+)\/hierarchy$/.exec(path);
      if (space) return this.hierarchy(decodeURIComponent(space[1]));
      // No previews of links.
      if (path === '/_matrix/client/v1/media/preview_url') return {};
      const member =
        /^\/_matrix\/client\/v3\/rooms\/([^/]+)\/state\/m\.room\.member\/([^/]+)$/.exec(path);
      if (member) {
        const [roomId, userId] = member.slice(1).map(decodeURIComponent);
        const one = this.room(roomId).members.find((other) => other.userId === userId);
        const words = { joined: 'join', invited: 'invite', left: 'leave' } as Record<
          string,
          string
        >;
        if (one) return { membership: words[one.membership] ?? one.membership };
      }
      const told = /^\/_matrix\/client\/v1\/room_summary\/(.+)$/.exec(path);
      const summary = told && this.summaries.get(decodeURIComponent(told[1]));
      if (summary) return summary;
      // No emoji packs and no earlier versions kept on the homeserver.
      if (/\/(account_data|state|relations|room_summary)\//.test(path)) {
        throw backendError('matrix', 'Not found', { errcode: 'M_NOT_FOUND', status: 404 });
      }
      throw this.backend.unsupported(`raw.request ${method} ${path}`);
    });
    this.on('media.upload', () => {
      this.uploads += 1;
      return { url: `mxc://example.org/uploaded-${this.uploads}` };
    });
    this.on('media.cancelUpload', done);
    this.on('room.setTyping', done);
    this.on('room.dropTyping', ({ roomId }) => {
      this.type(roomId, []);
      return null;
    });
    this.on('room.warm', done);
    this.on('room.prepareToEncrypt', () => false);
    this.on('room.loadDeparted', done);
    this.on('room.checkMembership', done);
    this.on('notifications.setRules', done);
    this.on('profile.refresh', done);
    this.on('notifications.muteRoom', ({ roomId, muted }) => {
      if (muted) this.muted.add(roomId);
      else this.muted.delete(roomId);
      this.accountData('m.push_rules', {
        global: {
          override: Array.from(this.muted, (id) => ({
            rule_id: id,
            default: false,
            enabled: true,
            actions: [],
            conditions: [{ kind: 'event_match', key: 'room_id', pattern: id }],
          })),
        },
      });
      return null;
    });
    this.on('user.ignore', ({ userIds }) => {
      userIds.forEach((userId) => this.ignored.add(userId));
      this.accountData('m.ignored_user_list', {
        ignored_users: Object.fromEntries(Array.from(this.ignored, (userId) => [userId, {}])),
      });
      return null;
    });
    this.on('notifications.inFront', done);
    this.on('notifications.local', () =>
      this.notifiedHere
        .filter(({ roomId, id }) => this.isUnread(roomId, id))
        .map((one) => this.listing(one))
    );
    this.on('notifications.list', ({ from, onlyHighlights }) => {
      if (!this.notified) {
        throw backendError('unsupported', 'The homeserver keeps no list of notifications');
      }
      const page = from === undefined ? 0 : Number(from);
      const notifications = (this.notified[page] ?? [])
        .map((one) => this.listing(one))
        .filter(({ highlight }) => highlight || !onlyHighlights);
      return {
        notifications,
        ...(page + 1 < this.notified.length ? { nextToken: String(page + 1) } : {}),
      };
    });
    this.on('notifications.stillUnread', ({ messages }) =>
      messages.map(({ roomId, eventId }) => this.isUnread(roomId, eventId))
    );
    this.on('homeserver.features', () => ({
      reportRoom: true,
      reportRoomUnstable: false,
      mutualRooms: true,
    }));
    this.on('room.join', ({ idOrAlias }) => {
      // The sync brings it later: `addRoom` does.
      const told = this.summaries.get(idOrAlias);
      if (told) return { roomId: told.room_id };
      this.change(idOrAlias, { membership: 'joined' });
      return { roomId: idOrAlias };
    });
    this.on('presence.inUse', done);
    this.on('account.setData', ({ type, content, roomId }, account) => {
      this.accountData(type, content, roomId, account);
      return null;
    });
    this.on('accounts.reorder', ({ accounts: order }) => {
      const accounts = this.backend.fixture('accounts', {}, null);
      accounts?.upsert(
        ...accounts.all().map((one) => ({ ...one, order: order.indexOf(one.account) }))
      );
      return null;
    });
    this.on('account.arrange', (asked, account) => {
      const type = arrangedType(asked);
      const now = this.backend.fixture('accountData', { type }, account)?.get();
      this.accountData(type, arrangedContent(now ?? undefined, asked), undefined, account);
      return null;
    });
  }

  private accountData(type: string, content: JsonValue, roomId?: string, account?: string) {
    [{}, { afterSync: true }, { afterSync: false }].forEach((extra) => {
      const params = { type, ...(roomId === undefined ? {} : { roomId }), ...extra };
      const fixture = this.backend.fixture('accountData', params, account);
      fixture?.set(content);
    });
  }

  private read(roomId: string, upTo?: string) {
    const room = this.room(roomId);
    const { events } = room;
    const last = upTo ?? events[events.length - 1]?.eventId;
    const index = events.findIndex(({ eventId }) => eventId === last);
    const rest = events.slice(index + 1).filter(({ isOwn }) => !isOwn).length;
    this.change(roomId, { unread: unreadOf({ messages: rest }) }, { fullyReadEventId: last });
  }

  // --- What a suite changes ---------------------------------------------------

  private verifications = 0;

  /** Another device of the account asks to be verified, or no longer does. */
  verify(asks: boolean) {
    this.verification?.set(
      asks
        ? {
            // Each is one of its own: one that was closed does not come back.
            flowId: `flow ${(this.verifications += 1)}`,
            incoming: true,
            otherUserId: ME,
            otherDeviceId: 'OTHERDEVICE',
            phase: 'requested',
            canScan: false,
            cancelledHere: false,
            keysMismatched: false,
            deviceVerified: false,
            crossed: false,
            expired: false,
          }
        : null
    );
  }

  /** Changes a room's place in the list and, with `details`, its details. */
  change(
    roomId: string,
    summary: Partial<RoomSummary>,
    details: Partial<Omit<RoomDetails, 'summary'>> = {}
  ) {
    const room = this.room(roomId);
    room.summary = { ...room.summary, ...summary };
    room.details = { ...room.details, ...details };
    this.publishRoom(roomId);
    this.refresh(roomId);
  }

  unread(roomId: string, fields: Partial<Unread>) {
    this.change(roomId, { unread: unreadOf(fields) });
  }

  /** Adds events at the end of a room, as they arrive. */
  push(roomId: string, ...added: EventFields[]) {
    const room = this.room(roomId);
    const events = added.map((fields) => fullEvent({ ts: Date.now(), ...fields }));
    room.events.push(...events);
    room.loaded += events.length;
    // A timeline around an older message does not follow the room.
    this.timelines.forEach((open) => {
      if (open.params.roomId === roomId && open.behind !== undefined) open.behind += events.length;
    });
    const newest = events[events.length - 1];
    this.change(roomId, { latest: summaryOf(newest), recencyTs: newest.ts });
  }

  patch(roomId: string, itemId: string, fields: Partial<EventItem>) {
    const room = this.room(roomId);
    this.find(roomId, itemId);
    room.events = room.events.map((event) =>
      event.id === itemId ? { ...event, ...fields } : event
    );
    this.refresh(roomId);
    this.changed(roomId, itemId);
  }

  remove(roomId: string, itemId: string) {
    const room = this.room(roomId);
    room.events = room.events.filter(({ id }) => id !== itemId);
    this.refresh(roomId);
  }

  /** Replaces a room's whole history; `loaded` of it starts in the timeline. */
  history(roomId: string, events: EventFields[], loaded?: number) {
    const room = this.room(roomId);
    room.events = events.map((fields) => fullEvent({ ts: this.now, ...fields }));
    room.loaded = loaded ?? events.length;
    this.refresh(roomId);
  }

  type(roomId: string, userIds: string[]) {
    this.room(roomId).typing = userIds;
    this.backend.fixture('typing', { roomId })?.set(userIds);
    if (userIds.length > 0) this.typingRooms.upsert({ roomId, userIds });
    else this.typingRooms.remove(roomId);
  }

  /** What a room calls someone, as the backend names who rings. */
  nameIn(roomId: string, userId: string): string | undefined {
    const one = this.room(roomId).members.find((member) => member.userId === userId);
    return one?.nameAmbiguous ? `${one.displayName} (${userId})` : one?.displayName;
  }

  pictureIn(roomId: string, userId: string): string | undefined {
    return this.room(roomId).members.find((member) => member.userId === userId)?.avatarUrl;
  }

  setMembers(roomId: string, members: (Partial<Member> & Pick<Member, 'userId'>)[]) {
    const room = this.room(roomId);
    room.members = members.map((fields) => person(fields.userId, fields));
    this.backend.fixture('members', { roomId })?.reset(room.members);
    const users = Object.fromEntries(
      room.members.flatMap(({ userId, powerLevel }) => (powerLevel ? [[userId, powerLevel]] : []))
    );
    this.change(
      roomId,
      { joinedCount: room.members.filter(({ membership }) => membership === 'joined').length },
      { powerLevels: { ...(room.details.powerLevels as object), users } }
    );
  }

  /** Changes how someone stands to a room, and by whom, when and why. */
  setMembership(
    roomId: string,
    userId: string,
    membership: Member['membership'],
    changedBy: string,
    reason?: string
  ) {
    if (this.untold) {
      this.untold.push(() => this.setMembership(roomId, userId, membership, changedBy, reason));
      return;
    }
    const { members, reasons } = this.room(roomId);
    reasons[userId] = reason;
    const before = members.find((one) => one.userId === userId);
    const changed = {
      ...(before ?? person(userId)),
      membership,
      changedBy: changedBy === userId ? undefined : changedBy,
      membershipTs: Date.now(),
    };
    this.setMembers(roomId, [...members.filter((one) => one !== before), changed]);
  }

  /** What becomes of a membership is told after the answer, once `bringMembers` is called. */
  lateMembers() {
    this.untold = [];
  }

  bringMembers() {
    const told = this.untold;
    this.untold = undefined;
    told?.forEach((tell) => tell());
  }

  /** What the homeserver says when it is asked for someone's profile. */
  setProfile(userId: string, profile: JsonValue) {
    this.profiles.set(userId, profile);
  }

  /** Refuses every change of a profile with this code; none allows it again. */
  refuseProfile(errcode?: string) {
    this.profileRefusal = errcode;
  }

  /** Whether the account verified someone, and whether that can be done at all. */
  setVouch(userId: string, vouch: UserVerification) {
    this.vouched.set(userId, vouch);
    this.backend.fixture('userVerification', { userId })?.set(vouch);
  }

  /**
   * Whose identity was replaced since the user verified them: what is sent in
   * the room is held for them, and goes once it is nobody any more.
   */
  setReplaced(roomId: string, userIds: string[]) {
    this.replaced.set(roomId, userIds);
    this.backend.fixture('replacedPeople', { roomId })?.set(userIds);
    new Set(this.heldHistory.map(([room]) => room)).forEach((room) =>
      this.backend.fixture('heldHistory', { roomId: room })?.set(this.waitingIn(room))
    );
    if (userIds.length > 0) return;
    this.room(roomId).events.forEach(({ id, sendState }) => {
      if (sendState?.t !== 'failed' || sendState.reason.t !== 'identityReplaced') return;
      this.patch(roomId, id, { eventId: `$held-${id}`, sendState: { t: 'sent' } });
    });
  }

  private anywhereReplaced(userId: string): boolean {
    return [...this.replaced.values()].some((all) => all.includes(userId));
  }

  /** For whom the keys of a room's history wait that were to go with an invitation. */
  private waitingIn(roomId: string): HeldHistory[] {
    return this.heldHistory
      .filter(([room, userId]) => room === roomId && this.anywhereReplaced(userId))
      .map(([, userId]) => ({ userId, share: { t: 'identityReplaced' } }));
  }

  /** What the backend says of such keys by now, whatever waited. */
  setHeldHistory(roomId: string, held: HeldHistory[]) {
    this.backend.fixture('heldHistory', { roomId })?.set(held);
  }

  /** One person of a room joins, leaves or changes, as the sync brings it. */
  changeMember(roomId: string, userId: string, fields: Partial<Member>) {
    const room = this.room(roomId);
    const before = room.members.find((one) => one.userId === userId);
    const next = { ...(before ?? person(userId)), ...fields };
    room.members = before
      ? room.members.map((one) => (one === before ? next : one))
      : [...room.members, next];
    this.backend.fixture('members', { roomId })?.upsert(next);
    this.change(roomId, {
      joinedCount: room.members.filter(({ membership }) => membership === 'joined').length,
    });
    if (fields.powerLevel !== undefined) {
      const levels = room.details.powerLevels as { users?: Record<string, number> };
      const users = { ...levels.users, [userId]: fields.powerLevel };
      this.setPowers(roomId, { ...levels, users });
    }
  }

  /** The homeserver has these power levels of a room, and the app has not heard of it. */
  setLevelsThere(roomId: string, powerLevels: JsonValue) {
    this.levelsThere.set(roomId, powerLevels);
  }

  /** The room's power levels change, and with them those of its members. */
  setPowers(roomId: string, powerLevels: JsonValue) {
    const { users = {}, users_default: usual = 0 } = powerLevels as {
      users?: Record<string, number>;
      users_default?: number;
    };
    this.levelsThere.delete(roomId);
    const room = this.room(roomId);
    const changed: Member[] = [];
    room.members = room.members.map((one) => {
      const powerLevel = users[one.userId] ?? usual;
      if (one.powerLevel === powerLevel) return one;
      changed.push({ ...one, powerLevel });
      return changed[changed.length - 1];
    });
    this.backend.fixture('members', { roomId })?.upsert(...changed);
    this.change(roomId, {}, { powerLevels, ownPowerLevel: users[ME] ?? usual });
  }

  /** Fills a room with so many more people, `Guest 0001` on. */
  crowd(roomId: string, count: number) {
    const guests = Array.from({ length: count }, (_, index) => {
      const number = String(index + 1).padStart(4, '0');
      return person(`@guest-${number}:example.org`, { displayName: `Guest ${number}` });
    });
    this.setMembers(roomId, [...this.room(roomId).members, ...guests]);
  }

  /**
   * Loses an update of who is in a room, so that the app asks for them
   * again, and leaves it without the answer until `resumeMembers`. Called
   * before the room is opened, its members are not known until then.
   */
  interruptMembers(roomId: string) {
    this.backend.fixture('members', { roomId })?.gap();
  }

  resumeMembers(roomId: string) {
    this.backend.fixture('members', { roomId })?.resume();
  }

  /** Sends everybody of a room again as they are, in another order. */
  resendMembers(roomId: string) {
    const fixture = this.backend.fixture('members', { roomId });
    fixture?.reset(clone(fixture.all()).reverse());
  }

  /** What the backend says of one thread, beyond what the room's messages tell. */
  setThread(roomId: string, rootId: string, fields: Partial<RoomThread>) {
    const known = this.threadFields.get(roomId) ?? new Map<string, Partial<RoomThread>>();
    known.set(rootId, { ...known.get(rootId), ...fields });
    this.threadFields.set(roomId, known);
    this.threads.get(roomId)?.reset(this.threadsOf(roomId));
  }

  /** The homeserver lists a room's threads so many at a time. */
  pageThreads(roomId: string, page: number) {
    this.threadPages.set(roomId, { listed: page, page });
    this.threads.get(roomId)?.reset(this.threadsOf(roomId));
  }

  /** Loses an update of a room's threads, and leaves the app without them until `resumeThreads`. */
  interruptThreads(roomId: string) {
    this.threads.get(roomId)?.gap();
  }

  resumeThreads(roomId: string) {
    this.threads.get(roomId)?.resume();
  }

  /** Sends a room's threads again as they are, in another order. */
  resendThreads(roomId: string) {
    this.threads.get(roomId)?.reset(this.threadsOf(roomId).reverse());
  }

  /** Changes an event of a room's state, by its type and state key. */
  setState(roomId: string, type: string, stateKey: string, content: JsonValue) {
    const { state } = this.room(roomId);
    const event: RoomStateEvent = { stateKey, sender: ADA, content };
    state[type] = [...(state[type] ?? []).filter((had) => had.stateKey !== stateKey), event];
    this.backend.fixture('roomState', { roomId, type })?.upsert(event);
  }

  /** Adds a room to the world, as when the account joins it elsewhere. */
  addRoom(fields: SummaryFields) {
    this.add({ summary: fields });
    this.publishRoom(fields.roomId);
  }

  /** When a room was created, where that is not when its first message was sent. */
  setCreated(roomId: string, ts: number) {
    this.created.set(roomId, ts);
  }

  /** What the homeserver tells of rooms the account is not in, by the ID or address asked for. */
  setSummaries(summaries: Record<string, SummaryThere>) {
    Object.entries(summaries).forEach(([name, summary]) => this.summaries.set(name, summary));
  }

  /** Whom the homeserver finds, by their addresses. */
  setDirectory(names: Record<string, string>) {
    this.directory = names;
  }

  /** Whether the account's list of direct chats gets those made only later. */
  setListLags(lags: boolean) {
    this.listLags = lags;
  }

  /** Whether rooms made stay away from the list until `addRoom` brings them. */
  setRoomsLag(lag: boolean) {
    this.roomsLag = lag;
  }

  /** Rooms the account is in that the app has not heard of (`addRoom` brings one). */
  setComing(roomIds: string[]) {
    this.coming = roomIds;
  }

  /** Whether the whole list of rooms has come from the homeserver. */
  setRoomListLoaded(roomListLoaded: boolean) {
    const session = this.backend.fixture('session', {});
    session?.set({ ...session.get()!, roomListLoaded });
  }

  /** What the account did and the homeserver did not take (`Session.dropped`). */
  setDropped(dropped: DroppedSend[]) {
    const session = this.backend.fixture('session', {});
    session?.set({ ...session.get()!, dropped });
  }

  /** Adds many rooms at once. */
  addRooms(rooms: SummaryFields[]) {
    rooms.forEach((summary) => this.add({ summary }));
    this.roomList.upsert(...rooms.map(({ roomId }) => this.room(roomId).summary));
  }

  forget(roomId: string) {
    this.listOf(this.ownerOf(roomId)).remove(roomId);
  }

  /** The account is in this room only, all others gone at once. */
  keepOnly(roomId: string) {
    this.roomList.reset(this.roomList.all().filter((summary) => summary.roomId === roomId));
  }

  /** These people are in the room's call; without any, it is over. */
  setCall(roomId: string, ...participants: string[]) {
    const call = { participants, devices: participants.length, mine: false, members: [] };
    this.change(roomId, { call: participants.length > 0 ? call : undefined });
  }

  /** Signs another account in on this device, below those there are. */
  addAccount({ account, displayName, rooms = [], spaces = [] }: OtherAccount) {
    const accounts = this.backend.fixture('accounts', {}, null);
    const [mine] = accounts?.all() ?? [];
    if (!accounts || !mine) return;
    const number = accounts.all().length + 1;
    rooms.forEach((summary) => this.add({ summary }));
    this.ownStreams(account, rooms.length);
    this.backend.keyed('typingRooms', {}, [], account);
    this.others.set(account, {
      rooms: this.backend.keyed(
        'rooms',
        {},
        rooms.map(({ roomId }) => this.room(roomId).summary),
        account
      ),
      spaces: this.backend.keyed('spaces', {}, spaces, account),
    });
    accounts.upsert({
      ...mine,
      account,
      displayName,
      avatarUrl: undefined,
      userId: account,
      slot: `slot-${number}`,
      signIn: `sign-in-${number}`,
      order: number - 1,
    });
  }

  /**
   * Loses an update of every list the account's rooms are shown by, so that
   * the app asks for them again, and leaves it without the answer until
   * `resumeLists`.
   */
  interruptLists() {
    this.lists().forEach((fixture) => fixture?.gap());
  }

  resumeLists() {
    this.lists().forEach((fixture) => fixture?.resume());
  }

  /**
   * Sends every list of rooms, spaces and accounts again as it is, in
   * another order: they are kept by their IDs, and come in none.
   */
  resendLists() {
    [this.roomList, this.spaces, ...Array.from(this.others.values(), Object.values).flat()].forEach(
      (list) => list.reset(list.all().reverse())
    );
    const accounts = this.backend.fixture('accounts', {}, null);
    accounts?.reset(accounts.all().reverse());
  }

  /**
   * Of every account, what says where its rooms and spaces stand is read
   * only once `releasePlaces` is called: the rooms are there before it.
   */
  holdPlaces() {
    this.places().forEach((fixture) => fixture?.gap());
  }

  releasePlaces() {
    this.places().forEach((fixture) => fixture?.resume());
  }

  private places() {
    const types = ['in.cinny.spaces', 'chat.dirac.pinned_rooms'];
    return [ME, ...this.others.keys()].flatMap((account) => [
      this.backend.fixture('spaces', {}, account),
      ...types.map((type) => this.backend.fixture('accountData', { type }, account)),
    ]);
  }

  private lists() {
    const types = ['in.cinny.spaces', 'chat.dirac.pinned_rooms', 'chat.dirac.pinned_spaces'];
    return [
      this.roomList,
      this.spaces,
      this.backend.fixture('accounts', {}, null),
      ...types.map((type) => this.backend.fixture('accountData', { type })),
    ];
  }

  /** Whom the app asks about by name now, beside a room as a whole. */
  presenceAsked(): string[] {
    return this.namedPresence.flatMap(({ users, fixture }) => (fixture.open > 0 ? users : []));
  }

  /** What the homeserver says of who is there, for each user given. */
  setPresence(states: Record<string, PresenceState>, statuses: Record<string, string> = {}) {
    this.presence = Object.entries(states).map(([userId, presence]) => ({
      userId,
      presence,
      statusMsg: statuses[userId],
      currentlyActive: presence === 'online',
      checkedTs: Date.now(),
      stale: false,
    }));
    this.presences.forEach((refresh) => refresh());
  }

  /** Without a room (`null`), the data of the whole account. */
  setAccountData(type: string, content: JsonValue, roomId?: string | null, account?: string) {
    this.accountData(type, content, roomId ?? undefined, account);
  }

  /**
   * What the account was notified about: the pages of the homeserver's list,
   * newest first (null for a homeserver without one), and what only this
   * device knows of.
   */
  setNotified(pages: Notified[][] | null, here: Notified[] = []) {
    this.notified = pages ?? undefined;
    this.notifiedHere = here;
  }

  /** Bans someone from rooms of the account. */
  setBans(userId: string, roomIds: string[]) {
    this.bans.set(userId, roomIds);
  }

  /** Leaves it unknown which rooms somebody is in until `lookUp`. */
  hide(userId: string) {
    this.unknownUsers.set(userId, () => undefined);
  }

  lookUp(userId: string) {
    this.unknownUsers.get(userId)?.();
    this.unknownUsers.delete(userId);
  }

  setSpaces(nodes: SpaceNode[]) {
    this.spaces.reset(nodes);
  }

  /** A space is left on another device: first the list of rooms tells, then that of spaces. */
  leaveSpace(spaceId: string) {
    this.forget(spaceId);
    setTimeout(() => this.spaces.remove(spaceId), 50);
  }

  /**
   * Answers the preview of a link with what the homeserver read on its page.
   * Without an answer the request waits for the next call; `null` refuses it.
   */
  preview(url: string, answer?: JsonValue) {
    const waiting = this.previews.get(url) ?? deferred<JsonValue>();
    this.previews.set(url, waiting);
    if (answer === undefined) return;
    // Nobody may ask for it: a refusal nobody hears of is no error.
    waiting.promise.catch(() => undefined);
    if (answer === null) waiting.reject(backendError('matrix', 'The page did not answer'));
    else waiting.resolve(answer);
  }

  /** How far an account of the app is with its start. */
  setAccountPhase(account: string, phase: AccountPhase) {
    const accounts = this.backend.fixture('accounts', {}, null);
    const one = accounts?.get(account);
    if (one) accounts?.upsert({ ...one, phase });
  }

  /**
   * What the second account hears of its rooms, apart from the first one's:
   * nothing (`held`), them, or that they cannot be had now (`lost`); `cleared`
   * ends them as a clear of its cache does, and nothing more is heard.
   */
  secondRooms(how: 'held' | 'told' | 'lost' | 'cleared') {
    const { backend } = this;
    this.otherRooms ??= backend.keyed(
      'rooms',
      {},
      backend.fixture('rooms', {})?.all() ?? [],
      ALSO_ME
    );
    this.otherRooms.refusal = how === 'lost' ? backendError('internal', 'Not now') : undefined;
    if (how === 'held' || how === 'cleared') this.otherRooms.wait();
    if (how === 'told') this.otherRooms.resume();
    if (how === 'lost') this.otherRooms.end({ code: 'internal', message: 'Not now' });
    if (how === 'cleared') this.otherRooms.end({ code: 'cancelled', message: 'Starting again' });
  }

  /** Edits are taken, but go out later: their messages do not show them yet. */
  queueEdits() {
    this.editsQueued = true;
  }

  /** Keeps the answers to a command back until `release`. */
  hold(method: CommandName) {
    this.held.set(method, deferred<void>());
  }

  release(method: CommandName) {
    this.held.get(method)?.resolve();
    this.held.delete(method);
  }

  /**
   * What loading more around a message brings comes after the answer, once
   * `bringLoaded` is called: the page shows the two one after the other.
   */
  lateLoaded() {
    this.loadedLate = true;
  }

  bringLoaded(roomId: string) {
    this.loadedLate = false;
    this.refresh(roomId);
  }

  /**
   * This device has only so many messages on each side of a linked one. The
   * homeserver's answer brings the others with `bringAround`.
   */
  knowsAround(messages: number) {
    this.around = messages;
  }

  bringAround(roomId: string) {
    const { events } = this.room(roomId);
    this.around = AROUND;
    this.timelines.forEach((open) => {
      const { focus } = open.params;
      if (open.params.roomId !== roomId || focus.t !== 'event') return;
      const index = events.findIndex((event) => event.eventId === focus.eventId);
      open.from = Math.min(open.from ?? 0, Math.max(0, index - AROUND));
      open.behind = Math.min(open.behind ?? 0, Math.max(0, events.length - 1 - index - AROUND));
    });
    this.refresh(roomId);
  }

  /** Who has read a message is asked, and not answered, or `refused`. */
  withholdReaders(refused = false) {
    this.backend.withhold(
      'readers',
      refused ? backendError('internal', 'It cannot be read') : undefined
    );
  }

  /** The messages of so many rooms are held back until a deletion is through the index. */
  withhold(rooms: number) {
    const index = this.searchIndex;
    index?.set({ ...index.get(), withheld: rooms });
  }

  /** This device indexes messages, and still opens its index: `indexRooms` ends that. */
  openIndex() {
    const index = this.searchIndex;
    index?.set({ ...index.get(), enabled: true, unavailable: 'opening', roomsKnown: false });
  }

  /** This device indexes messages, and has all of these rooms. */
  indexRooms(roomIds: string[]) {
    const index = this.searchIndex;
    const progress = {
      headEvent: null,
      headTs: null,
      backToken: null,
      failures: 0,
      retryAt: null,
      pendingGaps: 0,
      nextGap: null,
    };
    index?.set({
      ...index.get(),
      enabled: true,
      unavailable: undefined,
      roomsKnown: true,
      rooms: roomIds.map((roomId) => ({
        roomId,
        messages: this.room(roomId).events.length,
        picked: true,
        history: 'complete',
        waitingForKeys: 0,
        missing: 0,
        progress,
      })),
    });
  }

  /** From now on the index finds these, page by page, whatever is searched. */
  setFindings(...pages: SearchHit[][]) {
    this.findings = pages;
  }

  /** Searches asked from now on are answered only once `releaseSearches` is called. */
  holdSearches() {
    this.heldSearches = [];
  }

  releaseSearches() {
    const held = this.heldSearches;
    this.heldSearches = undefined;
    held?.forEach(({ release }) => release());
  }

  /** The index answers; what the homeserver is asked stays held back. */
  releaseIndexSearches() {
    this.heldSearches?.forEach(({ index, release }) => index && release());
  }

  /** A room's timelines show what changes only so many ms later, `null`: never. */
  delayRows(roomId: string, ms: number | null) {
    this.lateRows.set(roomId, ms);
  }

  /** Threads opened from now on have so many of their newest messages, and load as many at a time. */
  loadThreadsBy(messages: number) {
    this.threadPage = messages;
  }

  /** Answers a command only so many ms after it is asked. */
  answerAfter(method: CommandName, ms: number) {
    this.pauses.set(method, ms);
  }

  /**
   * Timelines opened from now on have their messages only once `releaseTimelines`
   * is called: with `again`, also those that were open before.
   */
  holdTimelines(again = false) {
    this.heldTimelines = again ? [...this.timelines] : [];
    this.heldTimelines.forEach(({ fixture }) => fixture.wait());
  }

  /** How often the timeline around an event was asked for. */
  timesAsked(eventId: string) {
    return this.backend.subscribed.filter(({ stream, params }) => {
      const { focus } = params as TimelineParams;
      return stream === 'timeline' && focus.t === 'event' && focus.eventId === eventId;
    }).length;
  }

  releaseTimelines() {
    this.heldTimelines?.forEach(({ fixture, refusal }) => {
      if (!refusal) {
        fixture.resume();
        return;
      }
      fixture.refusal = refusal;
      fixture.end(toErrorData(refusal));
    });
    this.heldTimelines = undefined;
  }

  /** Keeps back the details of a room not asked for yet, until `releaseRoom`. */
  holdRoom(roomId: string) {
    this.heldRooms.add(roomId);
  }

  releaseRoom(roomId: string) {
    this.heldRooms.delete(roomId);
    this.backend.fixture('room', { roomId })?.resume();
  }

  /** Refuses a command with an error until `allow`. */
  refuse(
    method: CommandName,
    message = 'Not now',
    code: ErrorCode = 'matrix',
    matrix?: MatrixErrorInfo
  ) {
    this.refused.set(method, { message, code, matrix });
  }

  /** Refuses a command the next time only. */
  refuseOnce(method: CommandName, message: string, code: ErrorCode) {
    this.refused.set(method, { message, code, once: true });
  }

  /** Makes the next runs of a command fail, each with its error. */
  fail(method: CommandName, ...failures: Failure[]) {
    this.failing.set(method, failures);
  }

  allow(method: CommandName) {
    this.refused.delete(method);
  }

  /** Refuses to open any thread, with an error; without one, threads open again. */
  refuseThreads(message?: string) {
    this.threadsRefused = message === undefined ? undefined : backendError('network', message);
    this.timelines
      .filter(({ params }) => params.focus.t === 'thread')
      .forEach(({ fixture }) => {
        // eslint-disable-next-line no-param-reassign
        fixture.refusal = this.threadsRefused;
      });
  }

  /**
   * Loses an update of a room's timelines, so that the app asks for them
   * again, and leaves it without the answer until `resume`.
   */
  interrupt(roomId: string) {
    this.timelines
      .filter(({ params }) => params.roomId === roomId)
      .forEach(({ fixture }) => fixture.gap());
  }

  /** The backend ends a room's timelines, and gives them to nobody until `resume`. */
  cutOff(roomId: string) {
    const error = backendError('internal', 'the stream broke');
    this.timelines
      .filter(({ params }) => params.roomId === roomId)
      .forEach(({ fixture }) => {
        // eslint-disable-next-line no-param-reassign
        fixture.refusal = error;
        fixture.end(toErrorData(error));
      });
  }

  resume(roomId: string) {
    this.timelines
      .filter(({ params }) => params.roomId === roomId)
      .forEach(({ params, fixture }) => {
        // eslint-disable-next-line no-param-reassign
        fixture.refusal = params.focus.t === 'thread' ? this.threadsRefused : undefined;
        fixture.resume();
      });
  }

  /**
   * The backend starts anew, as after its worker went: of a room's timelines it
   * has the newest messages again, and the rest once it is asked for them. That
   * a room starts there it knows only from the answer that there is no more.
   */
  startAnew(roomId: string, left: number) {
    const room = this.room(roomId);
    this.interrupt(roomId);
    this.startUntold.add(roomId);
    room.loaded = Math.min(room.loaded, left);
    this.timelines
      .filter(({ params }) => params.roomId === roomId)
      .forEach((open) => {
        /* eslint-disable no-param-reassign */
        if (open.params.focus.t === 'thread') open.loaded = left;
        if (open.params.focus.t === 'event') {
          const { eventId } = open.params.focus;
          const at = room.events.findIndex((event) => event.eventId === eventId);
          open.from = Math.max(0, at - left / 2);
        }
        /* eslint-enable no-param-reassign */
      });
    this.showRows(roomId);
    this.resume(roomId);
  }

  /** How many timelines of a room the app follows now. */
  followed(roomId: string): number {
    return this.timelines
      .filter(({ params }) => params.roomId === roomId)
      .reduce((sum, { fixture }) => sum + fixture.open, 0);
  }

  /** Says how much went up of the file being uploaded at once. */
  uploaded(current: number, total: number) {
    const [last] = this.backend.callsOf('timeline.sendAttachment').slice(-1);
    this.backend.deliver({
      t: 'event',
      account: ME,
      kind: 'uploadProgress',
      data: { progress: last.direct, current, total },
    });
  }

  /** The files the backend took, in order. */
  attachments(): Attachment[] {
    return clone(this.taken);
  }

  /** The SHA-256 of each of them, by its name. */
  attachmentSums(): Record<string, string> {
    return clone(this.takenSums);
  }

  /** The events of a room as the backend has them. */
  eventsOf(roomId: string): EventItem[] {
    return clone(this.room(roomId).events);
  }
}

/** What a suite does to the world through `window.world`. */
export type WorldControl = Pick<
  World,
  | 'now'
  | 'change'
  | 'unread'
  | 'push'
  | 'patch'
  | 'remove'
  | 'history'
  | 'type'
  | 'verify'
  | 'setMembers'
  | 'setMembership'
  | 'lateMembers'
  | 'bringMembers'
  | 'setProfile'
  | 'refuseProfile'
  | 'setVouch'
  | 'setReplaced'
  | 'setHeldHistory'
  | 'changeMember'
  | 'setPowers'
  | 'setLevelsThere'
  | 'crowd'
  | 'interruptMembers'
  | 'resumeMembers'
  | 'resendMembers'
  | 'setThread'
  | 'pageThreads'
  | 'interruptThreads'
  | 'resumeThreads'
  | 'resendThreads'
  | 'setState'
  | 'addRoom'
  | 'addRooms'
  | 'addAccount'
  | 'interruptLists'
  | 'resumeLists'
  | 'leaveSpace'
  | 'keepOnly'
  | 'setCall'
  | 'holdPlaces'
  | 'releasePlaces'
  | 'resendLists'
  | 'forget'
  | 'setDirectory'
  | 'setCreated'
  | 'setSummaries'
  | 'setListLags'
  | 'setRoomsLag'
  | 'setComing'
  | 'setRoomListLoaded'
  | 'setDropped'
  | 'fail'
  | 'presenceAsked'
  | 'setPresence'
  | 'setAccountData'
  | 'setSpaces'
  | 'setNotified'
  | 'setBans'
  | 'hide'
  | 'lookUp'
  | 'preview'
  | 'setAccountPhase'
  | 'secondRooms'
  | 'hold'
  | 'release'
  | 'delayRows'
  | 'answerAfter'
  | 'setRaw'
  | 'loadThreadsBy'
  | 'holdRoom'
  | 'holdTimelines'
  | 'releaseTimelines'
  | 'timesAsked'
  | 'lateLoaded'
  | 'knowsAround'
  | 'bringAround'
  | 'queueEdits'
  | 'bringLoaded'
  | 'releaseRoom'
  | 'refuse'
  | 'refuseOnce'
  | 'allow'
  | 'refuseThreads'
  | 'interrupt'
  | 'cutOff'
  | 'followed'
  | 'startAnew'
  | 'withhold'
  | 'withholdReaders'
  | 'openIndex'
  | 'indexRooms'
  | 'setFindings'
  | 'holdSearches'
  | 'releaseSearches'
  | 'releaseIndexSearches'
  | 'resume'
  | 'uploaded'
  | 'attachments'
  | 'attachmentSums'
  | 'eventsOf'
> & {
  /** The arguments of every run of a command, in order. */
  asked: <M extends CommandName>(method: M) => Commands[M]['params'][];
};

export const controlOf = (world: World): WorldControl => ({
  now: world.now,
  change: world.change.bind(world),
  unread: world.unread.bind(world),
  push: world.push.bind(world),
  patch: world.patch.bind(world),
  remove: world.remove.bind(world),
  history: world.history.bind(world),
  type: world.type.bind(world),
  verify: world.verify.bind(world),
  setMembers: world.setMembers.bind(world),
  setMembership: world.setMembership.bind(world),
  lateMembers: world.lateMembers.bind(world),
  bringMembers: world.bringMembers.bind(world),
  setProfile: world.setProfile.bind(world),
  refuseProfile: world.refuseProfile.bind(world),
  setVouch: world.setVouch.bind(world),
  setReplaced: world.setReplaced.bind(world),
  setHeldHistory: world.setHeldHistory.bind(world),
  changeMember: world.changeMember.bind(world),
  setPowers: world.setPowers.bind(world),
  setLevelsThere: world.setLevelsThere.bind(world),
  crowd: world.crowd.bind(world),
  interruptMembers: world.interruptMembers.bind(world),
  resumeMembers: world.resumeMembers.bind(world),
  resendMembers: world.resendMembers.bind(world),
  setThread: world.setThread.bind(world),
  pageThreads: world.pageThreads.bind(world),
  interruptThreads: world.interruptThreads.bind(world),
  resumeThreads: world.resumeThreads.bind(world),
  resendThreads: world.resendThreads.bind(world),
  setState: world.setState.bind(world),
  addRoom: world.addRoom.bind(world),
  addRooms: world.addRooms.bind(world),
  addAccount: world.addAccount.bind(world),
  interruptLists: world.interruptLists.bind(world),
  resumeLists: world.resumeLists.bind(world),
  leaveSpace: world.leaveSpace.bind(world),
  keepOnly: world.keepOnly.bind(world),
  setCall: world.setCall.bind(world),
  holdPlaces: world.holdPlaces.bind(world),
  releasePlaces: world.releasePlaces.bind(world),
  resendLists: world.resendLists.bind(world),
  forget: world.forget.bind(world),
  setDirectory: world.setDirectory.bind(world),
  setCreated: world.setCreated.bind(world),
  setSummaries: world.setSummaries.bind(world),
  setListLags: world.setListLags.bind(world),
  setRoomsLag: world.setRoomsLag.bind(world),
  setComing: world.setComing.bind(world),
  setDropped: world.setDropped.bind(world),
  setRoomListLoaded: world.setRoomListLoaded.bind(world),
  fail: world.fail.bind(world),
  presenceAsked: world.presenceAsked.bind(world),
  setPresence: world.setPresence.bind(world),
  setAccountData: world.setAccountData.bind(world),
  setSpaces: world.setSpaces.bind(world),
  setNotified: world.setNotified.bind(world),
  setBans: world.setBans.bind(world),
  hide: world.hide.bind(world),
  lookUp: world.lookUp.bind(world),
  preview: world.preview.bind(world),
  setAccountPhase: world.setAccountPhase.bind(world),
  secondRooms: world.secondRooms.bind(world),
  hold: world.hold.bind(world),
  release: world.release.bind(world),
  delayRows: world.delayRows.bind(world),
  answerAfter: world.answerAfter.bind(world),
  setRaw: world.setRaw.bind(world),
  loadThreadsBy: world.loadThreadsBy.bind(world),
  holdRoom: world.holdRoom.bind(world),
  holdTimelines: world.holdTimelines.bind(world),
  releaseTimelines: world.releaseTimelines.bind(world),
  timesAsked: world.timesAsked.bind(world),
  queueEdits: world.queueEdits.bind(world),
  lateLoaded: world.lateLoaded.bind(world),
  knowsAround: world.knowsAround.bind(world),
  bringAround: world.bringAround.bind(world),
  bringLoaded: world.bringLoaded.bind(world),
  releaseRoom: world.releaseRoom.bind(world),
  refuse: world.refuse.bind(world),
  refuseOnce: world.refuseOnce.bind(world),
  allow: world.allow.bind(world),
  refuseThreads: world.refuseThreads.bind(world),
  interrupt: world.interrupt.bind(world),
  cutOff: world.cutOff.bind(world),
  followed: world.followed.bind(world),
  startAnew: world.startAnew.bind(world),
  withhold: world.withhold.bind(world),
  withholdReaders: world.withholdReaders.bind(world),
  openIndex: world.openIndex.bind(world),
  indexRooms: world.indexRooms.bind(world),
  setFindings: world.setFindings.bind(world),
  holdSearches: world.holdSearches.bind(world),
  releaseSearches: world.releaseSearches.bind(world),
  releaseIndexSearches: world.releaseIndexSearches.bind(world),
  resume: world.resume.bind(world),
  uploaded: world.uploaded.bind(world),
  attachments: world.attachments.bind(world),
  attachmentSums: world.attachmentSums.bind(world),
  eventsOf: world.eventsOf.bind(world),
  asked: (method) => clone(world.backend.callsOf(method)),
});
