// Three invented accounts with their rooms and people, for the harness pages
// of the settings: what the backend answers, kept as a homeserver keeps it,
// so that a page that writes something reads it back.
import type { CommandName } from '../../src/backend/client';
import type {
  AccountManagement,
  AccountSummary,
  AccountUse,
  BackupInfo,
  Deactivated,
  DeletionLook,
  Device,
  IndexedRoom,
  JsonValue,
  KeyBackup,
  OwnPresence,
  RoomPrefetch,
  Session,
  UiaError,
} from '../../src/backend/protocol.gen';
import { AccountDataEvent } from '../../src/types/matrix/accountData';
import { roomSummary } from './fixtures';
import { INVENTED, inventedRoom, pack } from './inventedRooms';
import { ASTRO, FILM, MIKA, OWL, PIET, RHO, STUDIO } from './inventedPeople';
import { KeyedFixture, MockBackend, ValueFixture, backendError } from './mockBackend';
import { KeptSettings } from './keptSettings';
import { SettingsRooms } from './settingsRooms';
import { portrait } from './inventedMedia';

const [mika, owl, studio] = ['mika', 'owl', 'studio'].map(portrait);

const account = (
  id: string,
  displayName: string,
  avatarUrl: string,
  order: number
): AccountSummary => ({
  account: id,
  slot: `slot-${order}`,
  signIn: `sign-in-${order}`,
  phase: 'ready',
  userId: id,
  deviceId: 'DESK',
  homeserver: `https://${id.split(':')[1]}`,
  displayName,
  avatarUrl,
  order,
  sync: 'running',
  unread: { notifications: 0, mentions: 0 },
});
export { ASTRO, FILM, MIKA, OWL, STUDIO } from './inventedPeople';

export const ACCOUNTS = [
  account(STUDIO, 'Mika · Lumen Studio', studio, 1),
  account(MIKA, 'Mika Arai', mika, 0),
  account(OWL, 'nightowl', owl, 2),
];

const PRESENT: OwnPresence = { presence: 'online', disabled: false, untold: false };

const session = (summary: AccountSummary, fields: Partial<Session> = {}): Session => ({
  userId: summary.account,
  deviceId: 'DESK',
  homeserver: summary.homeserver ?? '',
  sync: 'running',
  refused: false,
  roomListLoaded: true,
  recovery: 'enabled',
  verified: true,
  verificationError: false,
  verificationChecking: false,
  identityReplaced: false,
  identityDamaged: false,
  identityMissing: false,
  ...fields,
});

const indexedRoom = (roomId: string, fields: Partial<IndexedRoom>): IndexedRoom => ({
  roomId,
  messages: 0,
  picked: false,
  history: 'notPicked',
  waitingForKeys: 0,
  missing: 0,
  progress: {
    headEvent: null,
    headTs: null,
    backToken: null,
    failures: 0,
    retryAt: null,
    pendingGaps: 0,
    nextGap: null,
  },
  ...fields,
});
const INDEXED = [
  indexedRoom('!film:harbor.example', {
    messages: 18_204,
    picked: true,
    history: 'complete',
    oldest: Date.UTC(2024, 2, 3, 12),
    waitingForKeys: 2,
    missing: 1,
  }),
  indexedRoom('!finn:harbor.example', { messages: 1, oldest: Date.UTC(2026, 11, 20, 12) }),
];

/** The versions of rooms the homeservers make. */
const VERSIONS = {
  default: '11',
  available: {
    9: 'stable',
    10: 'stable',
    11: 'stable',
    12: 'stable',
    'org.example.next': 'unstable',
  },
};

const NEW_KEY = 'EsTc aaaa bbbb cccc dddd';

const SEEN = Date.UTC(2026, 11, 22, 18, 5);
const device = (deviceId: string, displayName: string, fields: Partial<Device> = {}): Device => ({
  deviceId,
  displayName,
  lastSeenTs: SEEN,
  lastSeenIp: '203.0.113.7',
  current: false,
  hasKeys: true,
  verified: true,
  verificationError: false,
  ...fields,
});
const DEVICES = [
  device('DESK', 'Dirac on Linux', { current: true }),
  device('PHONE', 'Dirac on Android', { lastSeenTs: SEEN - 3_600_000 }),
  device('OLDTAB', 'Old tablet', { lastSeenTs: SEEN - 40 * 86_400_000, verified: false }),
  device('SCRIPT', 'Backup script', { hasKeys: false, verified: undefined }),
];

/** Everything a page wrote, and what it can read back. */
export class SettingsWorld {
  readonly backend: MockBackend;

  private readonly data = new Map<string, JsonValue>();

  private readonly dataFixtures = new Map<string, ValueFixture<'accountData'>[]>();

  private readonly listed = new Map<string, KeyedFixture<'accountDataEvents'>>();

  /** The address each account's homeserver knows, and whether it mails there. */
  readonly email: Record<string, { address?: string; mails: boolean }> = {
    [MIKA]: { address: 'mika@harbor.example', mails: false },
    [STUDIO]: { mails: false },
    [OWL]: { mails: false },
  };

  /** What each account's homeserver lets its users do; everything if it does not say. */
  readonly allows: Record<string, Record<string, JsonValue>> = {
    [MIKA]: { 'm.profile_fields': { enabled: true } },
    [STUDIO]: { 'm.profile_fields': { enabled: true } },
  };

  /** What each account's profile holds besides its name and picture. */
  readonly profiles: Record<string, Record<string, JsonValue>> = {};

  /** Why a homeserver refuses to change a profile's field, if it does. */
  readonly refusedFields: Record<string, string> = {};

  /** The message backup on each account's homeserver. */
  readonly backup: Record<string, BackupInfo> = Object.fromEntries(
    [MIKA, STUDIO, OWL].map((id) => [
      id,
      { version: '3', count: 4812, keyMatches: true, trusted: true, setupUnfinished: false },
    ])
  );

  /** Where each account's identity provider ends sessions and accounts, if it has one. */
  readonly provider: Record<string, Partial<AccountManagement>> = {};

  /** How each homeserver answers when an account is to be deleted, and what is seen after. */
  deletion: { answer: Deactivated; look: DeletionLook } = {
    answer: { t: 'closed', recorded: true, removed: true },
    look: 'open',
  };

  /** The password the homeserver asks for before it logs devices out. */
  password = 'open sesame';

  /** The largest file the homeservers take. */
  uploadLimit = 50e6;

  /** The sign-in of the account that is open in the app. */
  readonly signIn = 'sign-in-0';

  readonly rooms: SettingsRooms;

  /** The settings that follow the accounts. */
  readonly kept: KeptSettings;

  /** What each account's stores take on this device, as an app knows it. */
  readonly sizes: AccountUse[] = [
    { account: MIKA, rooms: 410e6, media: 96e6, index: 236e6 },
    { account: OWL, rooms: 160e6, media: 0, index: 0 },
    { account: STUDIO, rooms: 42e6, media: 12e6, index: 8e6 },
  ];

  /** What each room fetches ahead. */
  private readonly choices: Record<string, RoomPrefetch> = {};

  private asks = 0;

  constructor(several: boolean) {
    this.backend = new MockBackend({ account: MIKA, capabilities: ['mediaPrefetch'] });
    const { backend } = this;
    // The page's own list of accounts is open already: it hears of these.
    backend.fixture('accounts', {}, null)?.reset(several ? ACCOUNTS : [ACCOUNTS[1]]);
    ACCOUNTS.forEach((summary) => {
      const id = summary.account;
      const rooms = INVENTED[id].map(({ summary: room }) => room);
      backend.keyed('rooms', {}, rooms, id);
      backend.value('blockedMentions', {}, { users: [] }, id);
      backend.value(
        'searchIndex',
        {},
        {
          enabled: id !== OWL,
          settled: true,
          roomsKnown: true,
          rooms: id === MIKA ? INDEXED : [],
          stamp: { revision: 0, session: id },
          withheld: 0,
        },
        id
      );
      backend.value('session', {}, session(summary), id);
      backend.value('devices', {}, { devices: DEVICES, status: 'ready' }, id);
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
          backupAvailable: true,
        },
        id
      );
      backend.value('verification', {}, null, id);
      backend.value('devices.link', {}, null, id);
      backend.value('ownPresence', {}, PRESENT, id);
      backend.value('recentEmoji', {}, { reaction: [], message: [] }, id);
      backend.value('push', {}, { pusher: 'set', lastPushAt: Date.UTC(2026, 11, 23, 2, 14) }, id);
    });
    this.rooms = new SettingsRooms(backend, INVENTED, MIKA);
    this.kept = new KeptSettings(backend, [MIKA, STUDIO, OWL]);
    backend.fixture('blockedMentions', {}, MIKA)?.set({ users: [PIET.userId, RHO.userId] });
    this.write(MIKA, 'm.ignored_user_list', { ignored_users: { '@gale:elsewhere.example': {} } });
    this.write(MIKA, AccountDataEvent.DiracHiddenMedia, {
      user_ids: [RHO.userId],
      room_ids: [FILM],
    });
    this.write(MIKA, AccountDataEvent.DiracRoomNotifications, {
      rooms: { [ASTRO]: { regular: 'notify_silent' } },
    });
    this.mute(MIKA, FILM, true);
    this.write(
      MIKA,
      AccountDataEvent.PoniesUserEmotes,
      pack('Mine', ['blossom', 'matcha', 'cat', 'music', 'camera', 'moonlight', 'tea', 'sprout'])
    );
    this.write(MIKA, AccountDataEvent.PoniesEmoteRooms, {
      rooms: { [ASTRO]: { sky: {} }, '!left:harbor.example': { '': {} } },
    });

    backend.onStream('accountData', ({ type }, id = MIKA) => {
      const key = `${id} ${type}`;
      const fixture = new ValueFixture<'accountData'>(backend, this.data.get(key) ?? null);
      this.dataFixtures.set(key, [...(this.dataFixtures.get(key) ?? []), fixture]);
      return fixture;
    });
    backend.onStream('accountDataEvents', ({ roomId }, id = MIKA) => {
      const own = roomId
        ? Object.entries(this.rooms.dataOf(roomId))
        : [...this.data]
            .filter(([key]) => key.startsWith(`${id} `))
            .map(([key, content]) => [key.slice(id.length + 1), content] as const);
      const fixture = new KeyedFixture<'accountDataEvents'>(
        backend,
        'type',
        own.map(([type, content]) => ({ type, content }))
      );
      this.listed.set(roomId ?? id, fixture);
      return fixture;
    });
    this.answer();
  }

  /** Global account data, as another device or this page writes it. */
  write(id: string, type: string, content: JsonValue) {
    const key = `${id} ${type}`;
    this.data.set(key, content);
    this.dataFixtures.get(key)?.forEach((fixture) => fixture.set(content));
    this.listed.get(id)?.upsert({ type, content });
  }

  read(id: string, type: string): JsonValue | undefined {
    return this.data.get(`${id} ${type}`);
  }

  /** Changes how a room stands in the search index. */
  indexed(roomId: string, fields?: Partial<IndexedRoom>, id = MIKA) {
    const fixture = this.backend.fixture('searchIndex', {}, id);
    if (!fixture) return;
    const now = fixture.get();
    const was = now.rooms.find((one) => one.roomId === roomId);
    const others = now.rooms.filter((one) => one !== was);
    fixture.set({
      ...now,
      rooms: fields ? [...others, { ...(was ?? indexedRoom(roomId, {})), ...fields }] : others,
    });
  }

  /** Changes how an account's whole index stands. */
  index(fields: object, id = MIKA) {
    const fixture = this.backend.fixture('searchIndex', {}, id);
    fixture?.set({ ...fixture.get(), ...fields });
  }

  /** Mutes a room as every Matrix client does, with a push rule; the backend goes by it. */
  mute(id: string, roomId: string, muted: boolean) {
    const now = this.read(id, AccountDataEvent.PushRules) as
      | { global: { override: { rule_id: string }[] } }
      | undefined;
    const others = (now?.global.override ?? []).filter((rule) => rule.rule_id !== roomId);
    const rule = {
      rule_id: roomId,
      default: false,
      enabled: true,
      actions: [],
      conditions: [{ kind: 'event_match', key: 'room_id', pattern: roomId }],
    };
    this.write(id, AccountDataEvent.PushRules, {
      global: { override: muted ? [rule, ...others] : others },
    } as JsonValue);
    const rooms = this.backend.fixture('rooms', {}, id);
    const room = rooms?.get(roomId);
    if (room) rooms?.upsert({ ...room, unread: { ...room.unread, muted } });
  }

  /** Changes what the session of an account says. */
  session(fields: Partial<Session>, id = MIKA) {
    const fixture = this.backend.fixture('session', {}, id);
    fixture?.set({ ...fixture.get(), ...fields });
  }

  /** Changes what an account's message backup says on this device. */
  keyBackup(fields: Partial<KeyBackup>, id = MIKA) {
    const fixture = this.backend.fixture('keyBackup', {}, id);
    fixture?.set({ ...fixture.get(), ...fields });
  }

  devices(change: (devices: Device[]) => Device[], id = MIKA) {
    const fixture = this.backend.fixture('devices', {}, id);
    if (fixture) fixture.set({ ...fixture.get(), devices: change(fixture.get().devices) });
  }

  /** What an account's homeserver makes of its presence. */
  presence(fields: Partial<OwnPresence>, id = MIKA) {
    this.backend.fixture('ownPresence', {}, id)?.set({ ...PRESENT, ...fields });
  }

  /** Changes how an account shows. */
  profile(fields: Partial<AccountSummary>, id = MIKA) {
    const fixture = this.backend.fixture('accounts', {}, null);
    fixture?.reset(
      ACCOUNTS.map((one) => (one.account === id ? Object.assign(one, fields) : one)).filter((one) =>
        fixture.get(one.account)
      )
    );
  }

  /** Has the backend refuse a command with these words. */
  refuse(method: CommandName, message: string) {
    this.backend.handle(method, () => {
      throw backendError('network', message);
    });
  }

  /** Every command is answered again. */
  heal() {
    this.answer();
  }

  /** Asks for the account's password, as homeservers do, until it is right. */
  private async confirm(requestId: number, error?: UiaError): Promise<void> {
    const { backend } = this;
    const before = backend.replies.length;
    this.asks += 1;
    backend.deliver({
      t: 'ask',
      id: this.asks,
      req: requestId,
      kind: 'uia',
      data: {
        flows: [['m.login.password']],
        completed: [],
        params: {},
        fallback: {},
        session: 'the-one',
        error,
      },
    });
    const answer = await new Promise((resolve) => {
      const wait = setInterval(() => {
        if (backend.replies.length === before) return;
        clearInterval(wait);
        resolve(backend.replies[before]);
      }, 10);
    });
    if (!answer) throw backendError('cancelled', 'given up');
    if ((answer as { password?: string }).password === this.password) return;
    await this.confirm(requestId, { errcode: 'M_FORBIDDEN', message: 'Invalid password' });
  }

  private answer() {
    const { backend } = this;
    const ignore = (id: string, change: (users: Record<string, object>) => void) => {
      const now = this.read(id, 'm.ignored_user_list') as
        | { ignored_users?: Record<string, object> }
        | undefined;
      const users = { ...now?.ignored_users };
      change(users);
      this.write(id, 'm.ignored_user_list', { ignored_users: users } as JsonValue);
      return null;
    };
    backend
      .handle('profile.setDisplayName', ({ displayName }, id = MIKA) => {
        this.profile({ displayName }, id);
        return null;
      })
      .handle('profile.refresh', (_, id = MIKA) => ({ ...this.profiles[id] }))
      .handle('profile.setAvatar', ({ url }, id = MIKA) => {
        this.profile({ avatarUrl: url }, id);
        return null;
      })
      .handle('media.upload', () => ({ url: 'mxc://harbor.example/new-picture' }))
      .handle('crypto.backupInfo', (_, id = MIKA) => ({ ...this.backup[id] }))
      .handle('crypto.backupDeletionPlan', () => ({
        kind: 'delete' as const,
        version: '3',
        publicKey: 'aa',
      }))
      .handle('crypto.enableRecovery', (_, id = MIKA) => {
        this.session({ recovery: 'enabled' }, id);
        return { recoveryKey: NEW_KEY };
      })
      .handle('crypto.resetIdentity', async (_, id = MIKA, requestId = 0) => {
        await this.confirm(requestId);
        this.session({ verified: true, recovery: 'enabled', identityMissing: false }, id);
        return { recoveryKey: NEW_KEY, change: 'one' };
      })
      .handle('crypto.keepRecoveryKey', () => null)
      .handle('crypto.restoreBackup', () => ({
        total: 4812,
        imported: 1,
        skipped: 4810,
        failed: 1,
      }))
      .handle('crypto.exportKeys', () => ({ data: '-----BEGIN MEGOLM SESSION DATA-----' }))
      .handle('crypto.importKeys', ({ passphrase }) => {
        if (passphrase !== this.password) {
          throw backendError('bad_request', 'wrong passphrase, or a damaged file');
        }
        return { imported: 1, total: 312 };
      })
      .handle('crypto.requestDeviceVerification', () => null)
      .handle('crypto.recover', () => null)
      .handle('devices.linkSupport', () => ({ show: true }))
      .handle('devices.refresh', () => null)
      .handle('devices.rename', ({ deviceId, displayName }, id = MIKA) => {
        this.devices(
          (all) => all.map((one) => (one.deviceId === deviceId ? { ...one, displayName } : one)),
          id
        );
        return null;
      })
      .handle('devices.accountManagement', (_, id = MIKA) => ({
        remove: {},
        unreachable: false,
        ...this.provider[id],
      }))
      .handle('account.deactivate', async (_, id = MIKA, requestId = 0) => {
        // Noted before the request goes out, as the backend does.
        this.profile({ deletion: 'underWay' }, id);
        try {
          await this.confirm(requestId);
        } catch (error) {
          this.profile({ deletion: undefined }, id);
          throw error;
        }
        const { answer } = this.deletion;
        if (answer.t === 'unknown') this.profile({ deletion: 'notKnown' }, id);
        else if (answer.t !== 'closed') this.profile({ deletion: undefined }, id);
        else if (!answer.recorded) this.profile({ deletion: 'confirmed' }, id);
        return answer;
      })
      .handle('account.deletionCheck', () => this.deletion.look)
      .handle('account.finishDeletion', () => this.deletion.answer)
      .handle('account.notePageDeletion', ({ opening }, id = MIKA) => {
        this.profile({ deletion: opening ? 'onProviderPage' : undefined }, id);
        return null;
      })
      .handle('devices.delete', async ({ deviceIds }, id = MIKA, requestId = 0) => {
        await this.confirm(requestId);
        this.devices((all) => all.filter((one) => !deviceIds.includes(one.deviceId)), id);
        return null;
      })
      .handle('search.pickRoom', ({ roomId, picked }, id = MIKA) => {
        this.indexed(roomId, { picked, history: picked ? 'fetching' : 'notPicked' }, id);
        return null;
      })
      .handle('storage.use', () => ({
        accounts: this.sizes.filter((one) =>
          this.backend.fixture('accounts', {}, null)?.get(one.account)
        ),
      }))
      .handle('search.setIndexing', ({ enabled }, id = MIKA) => {
        this.index(enabled ? { enabled } : { enabled, rooms: [] }, id);
        const size = this.sizes.find((one) => one.account === id);
        if (size && !enabled) size.index = 0;
        return null;
      })
      .handle('search.reset', ({ keepPicks }, id = MIKA) => {
        const index = this.backend.fixture('searchIndex', {}, id);
        if (!index) return null;
        const now = index.get();
        const again = (one: IndexedRoom) => indexedRoom(one.roomId, { ...one, messages: 0 });
        index.set({
          ...now,
          unavailable: undefined,
          rooms: keepPicks ? now.rooms.filter((one) => one.picked).map(again) : [],
        });
        return null;
      })
      .handle('search.forgetRoom', ({ roomId }, id = MIKA) => {
        this.indexed(roomId, undefined, id);
        return null;
      })
      .handle('session.syncStalls', () => [])
      .handle('session.anyUnsent', () => false)
      .handle('room.getStates', ({ roomIds, type }) =>
        roomIds.map((roomId) => ({ roomId, events: this.rooms.events(roomId, type) }))
      )
      .handle('user.ignore', ({ userIds }, id = MIKA) =>
        ignore(id, (users) => userIds.forEach((one) => Object.assign(users, { [one]: {} })))
      )
      .handle('user.unignore', ({ userIds }, id = MIKA) =>
        ignore(id, (users) => userIds.forEach((one) => Reflect.deleteProperty(users, one)))
      )
      .handle('notifications.setBlockedMention', ({ userId, blocked }, id = MIKA) => {
        const fixture = backend.fixture('blockedMentions', {}, id);
        const users = (fixture?.get().users ?? []).filter((one) => one !== userId);
        fixture?.set({ users: blocked ? [...users, userId] : users });
        return null;
      })
      .handle('account.setData', ({ roomId, type, content }, id = MIKA) => {
        if (roomId) this.listed.get(roomId)?.upsert({ type, content });
        else this.write(id, type, content);
        return null;
      })
      .handle('room.setState', ({ roomId, type, stateKey, content }) => {
        this.rooms.set(roomId, type, content, stateKey);
        return { eventId: '$set' };
      })
      .handle('room.via', () => ['harbor.example'])
      .handle('room.loadDeparted', () => null)
      .handle('room.join', ({ idOrAlias }, id = MIKA) => {
        this.rooms.add(id, inventedRoom(roomSummary({ roomId: idOrAlias, name: 'The new one' })));
        return { roomId: idOrAlias };
      })
      .handle('timeline.sendConfirmed', () => ({ eventId: '$sent' }))
      .handle('prefetch.roomChoice', ({ roomId }) => this.choices[roomId] ?? 'default')
      .handle('prefetch.setRoomChoice', ({ roomId, choice }) => {
        this.choices[roomId] = choice;
        return null;
      })
      .handle('notifications.muteRoom', ({ roomId, muted }, id = MIKA) => {
        this.mute(id, roomId, muted);
        return null;
      })
      .handle('notifications.setRules', () => null)
      .handle('raw.request', ({ method, path, body }, id = MIKA) => {
        const ofRoom = this.rooms.request({ method, path, body }, id);
        if (ofRoom !== undefined) return ofRoom;
        const email = this.email[id];
        const type = path.split('/account_data/')[1];
        if (method === 'GET' && type) {
          const content = this.read(id, decodeURIComponent(type));
          if (content) return content;
          throw backendError('matrix', 'Not found', { status: 404, errcode: 'M_NOT_FOUND' });
        }
        if (path.endsWith('/capabilities')) {
          return { capabilities: { 'm.room_versions': VERSIONS, ...this.allows[id] } };
        }
        const [, person, field] = path.match(/\/profile\/([^/]+)(?:\/(.+))?$/) ?? [];
        if (person) {
          const whose = decodeURIComponent(person);
          const held = this.profiles[whose] ?? {};
          this.profiles[whose] = held;
          if (!field) return held;
          const errcode = this.refusedFields[field];
          if (errcode) throw backendError('matrix', 'Refused', { status: 403, errcode });
          if (method === 'DELETE') delete held[field];
          else Object.assign(held, body);
          return {};
        }
        if (path.endsWith('/joined_rooms')) return { joined_rooms: this.rooms.joinedBy(id) };
        if (path.endsWith('/media/config')) return { 'm.upload.size': this.uploadLimit };
        if (path.endsWith('/account/3pid')) {
          return { threepids: email.address ? [{ medium: 'email', address: email.address }] : [] };
        }
        if (method === 'GET' && path.endsWith('/pushers')) {
          return {
            pushers: email.mails ? [{ app_id: 'm.email', pushkey: email.address ?? '' }] : [],
          };
        }
        if (method === 'POST' && path.endsWith('/pushers/set')) {
          email.mails = (body as { kind: string | null }).kind === 'email';
          return {};
        }
        throw backend.unsupported(`${method} ${path}`);
      });
  }
}
