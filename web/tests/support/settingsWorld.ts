// Three invented accounts with their rooms and people, for the harness pages
// of the settings: what the backend answers, kept as a homeserver keeps it,
// so that a page that writes something reads it back.
import type { CommandName } from '../../src/backend/client';
import type {
  AccountSummary,
  BackupInfo,
  Device,
  IndexedRoom,
  JsonValue,
  RoomSummary,
  Session,
  UiaError,
} from '../../src/backend/protocol.gen';
import { AccountDataEvent } from '../../src/types/matrix/accountData';
import { roomSummary } from './fixtures';
import { KeyedFixture, MockBackend, ValueFixture, backendError } from './mockBackend';
import ada from '../fixtures/portraits/ada.svg';
import astro from '../fixtures/portraits/astro.svg';
import finn from '../fixtures/portraits/finn.svg';
import iris from '../fixtures/portraits/iris.svg';
import mika from '../fixtures/portraits/mika.svg';
import nova from '../fixtures/portraits/nova.svg';
import owl from '../fixtures/portraits/owl.svg';
import piet from '../fixtures/portraits/piet.svg';
import rho from '../fixtures/portraits/rho.svg';
import studio from '../fixtures/portraits/studio.svg';

export const MIKA = '@mika:harbor.example';
export const STUDIO = '@m.arai:lumen.example';
export const OWL = '@nightowl:sky.example';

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
export const ACCOUNTS = [
  account(STUDIO, 'Mika · Lumen Studio', studio, 1),
  account(MIKA, 'Mika Arai', mika, 0),
  account(OWL, 'nightowl', owl, 2),
];

export const ASTRO = '!astro:harbor.example';
export const FILM = '!film:harbor.example';
const person = (userId: string, displayName: string, avatarUrl?: string) => ({
  userId,
  displayName,
  avatarUrl,
});
const FINN = person('@finn:harbor.example', 'Finn', finn);
const IRIS = person('@iris:harbor.example', 'Iris Vale', iris);
const PIET = person('@piet:harbor.example', 'Piet', piet);
const RHO = person('@rho:sky.example', 'Rho', rho);
const ADA = person('@ada:lumen.example', 'Ada', ada);

const ROOMS: Record<string, RoomSummary[]> = {
  [MIKA]: [
    roomSummary({
      roomId: ASTRO,
      name: 'Astrophotography',
      avatarUrl: astro,
      topic: 'Clear skies, long exposures',
      heroes: [FINN, IRIS, PIET],
      joinedCount: 48,
      encrypted: true,
    }),
    roomSummary({
      roomId: FILM,
      name: 'Film Club',
      heroes: [IRIS, RHO],
      joinedCount: 12,
    }),
    roomSummary({
      roomId: '!finn:harbor.example',
      name: 'Finn',
      avatarUrl: finn,
      isDirect: true,
      directTargets: [FINN.userId],
      heroes: [FINN],
      encrypted: true,
    }),
    roomSummary({
      roomId: '!sky:harbor.example',
      name: 'Night Sky',
      avatarUrl: nova,
      isSpace: true,
      roomType: 'm.space',
      joinedCount: 61,
    }),
  ],
  [STUDIO]: [
    roomSummary({
      roomId: '!briefs:lumen.example',
      name: 'Briefs',
      heroes: [ADA],
      joinedCount: 6,
    }),
  ],
  [OWL]: [],
};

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

/** A picture of a pack; the harness serves the drawing its address names. */
const image = (name: string) => ({
  url: `mxc://harbor.example/emoji-${name}`,
  info: { w: 96, h: 96, mimetype: 'image/png' },
});
const pack = (name: string, names: string[], meta: Record<string, string> = {}): JsonValue => ({
  pack: { display_name: name, ...meta },
  images: Object.fromEntries(names.map((one) => [one, image(one)])),
});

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
  readonly allows: Record<string, JsonValue> = {};

  /** The message backup on each account's homeserver. */
  readonly backup: Record<string, BackupInfo> = Object.fromEntries(
    [MIKA, STUDIO, OWL].map((id) => [
      id,
      { version: '3', count: 4812, keyMatches: true, trusted: true, setupUnfinished: false },
    ])
  );

  /** Where each account's identity provider ends sessions, if it has one. */
  readonly provider: Record<string, { devices?: string; remove: Record<string, string> }> = {};

  /** The password the homeserver asks for before it logs devices out. */
  password = 'open sesame';

  /** The largest file the homeservers take. */
  uploadLimit = 50e6;

  /** The packs of each room, by state key. */
  readonly packs: Record<string, Record<string, JsonValue>> = {
    [ASTRO]: {
      sky: pack('Sky watchers', ['moon', 'comet', 'startrail'], { attribution: 'Drawn by Finn' }),
      odd: { pack: { display_name: 7 }, images: { gone: null, text: 'x', fine: image('star') } },
    },
    '!sky:harbor.example': { '': pack('Night Sky', ['scope', 'dew']) },
    [FILM]: { old: {} },
  };

  private asks = 0;

  constructor(several: boolean) {
    this.backend = new MockBackend({ account: MIKA, capabilities: ['mediaPrefetch'] });
    const { backend } = this;
    // The page's own list of accounts is open already: it hears of these.
    backend.fixture('accounts', {}, null)?.reset(several ? ACCOUNTS : [ACCOUNTS[1]]);
    ACCOUNTS.forEach((summary) => {
      const id = summary.account;
      backend.keyed('rooms', {}, ROOMS[id], id);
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
      backend.value('push', {}, { pusher: 'set', lastPushAt: Date.UTC(2026, 11, 23, 2, 14) }, id);
    });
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
      const own = [...this.data].filter(([key]) => key.startsWith(`${id} `));
      const fixture = new KeyedFixture<'accountDataEvents'>(
        backend,
        'type',
        roomId ? [] : own.map(([key, content]) => ({ type: key.slice(id.length + 1), content }))
      );
      if (!roomId) this.listed.set(id, fixture);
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

  /** Mutes a room as every Matrix client does, with a push rule. */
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
  }

  /** Changes what the session of an account says. */
  session(fields: Partial<Session>, id = MIKA) {
    const fixture = this.backend.fixture('session', {}, id);
    fixture?.set({ ...fixture.get(), ...fields });
  }

  devices(change: (devices: Device[]) => Device[], id = MIKA) {
    const fixture = this.backend.fixture('devices', {}, id);
    if (fixture) fixture.set({ ...fixture.get(), devices: change(fixture.get().devices) });
  }

  /** Changes how an account shows. */
  profile(fields: Partial<AccountSummary>, id = MIKA) {
    const fixture = this.backend.fixture('accounts', {}, null);
    fixture?.reset(
      ACCOUNTS.map((one) => (one.account === id ? Object.assign(one, fields) : one)).filter(
        (one) => fixture.get(one.account)
      )
    );
  }

  /** Has the backend refuse a command with these words. */
  refuse(method: CommandName, message: string) {
    this.backend.handle(method, () => {
      throw backendError('network', message);
    });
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

  private packEvents(roomId: string) {
    return Object.entries(this.packs[roomId] ?? {}).map(([stateKey, content]) => ({
      type: 'im.ponies.room_emotes',
      state_key: stateKey,
      event_id: `$${roomId}${stateKey}`,
      content,
    }));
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
      .handle('crypto.restoreBackup', () => ({ total: 4812, imported: 1, skipped: 4810, failed: 1 }))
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
        ...(this.provider[id] ?? { remove: {} }),
        unreachable: false,
      }))
      .handle('devices.delete', async ({ deviceIds }, id = MIKA, requestId = 0) => {
        await this.confirm(requestId);
        this.devices((all) => all.filter((one) => !deviceIds.includes(one.deviceId)), id);
        return null;
      })
      .handle('search.pickRoom', ({ roomId, picked }, id = MIKA) => {
        this.indexed(roomId, { picked, history: picked ? 'fetching' : 'notPicked' }, id);
        return null;
      })
      .handle('search.forgetRoom', ({ roomId }, id = MIKA) => {
        this.indexed(roomId, undefined, id);
        return null;
      })
      .handle('session.syncStalls', () => [])
      .handle('room.getStates', ({ roomIds }) =>
        roomIds.map((roomId) => ({ roomId, events: this.packEvents(roomId) }))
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
      .handle('account.setData', ({ type, content }, id = MIKA) => {
        this.write(id, type, content);
        return null;
      })
      .handle('notifications.muteRoom', ({ roomId, muted }, id = MIKA) => {
        this.mute(id, roomId, muted);
        return null;
      })
      .handle('notifications.setRules', () => null)
      .handle('raw.request', ({ method, path, body }, id = MIKA) => {
        const email = this.email[id];
        const type = path.split('/account_data/')[1];
        if (method === 'GET' && type) {
          const content = this.read(id, decodeURIComponent(type));
          if (content) return content;
          throw backendError('matrix', 'Not found', { status: 404, errcode: 'M_NOT_FOUND' });
        }
        if (path.endsWith('/capabilities')) return { capabilities: this.allows[id] ?? {} };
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
