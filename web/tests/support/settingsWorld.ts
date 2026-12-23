// Three invented accounts with their rooms and people, for the harness pages
// of the settings: what the backend answers, kept as a homeserver keeps it,
// so that a page that writes something reads it back.
import type { CommandName } from '../../src/backend/client';
import type {
  AccountSummary,
  JsonValue,
  RoomSummary,
} from '../../src/backend/protocol.gen';
import { AccountDataEvent } from '../../src/types/matrix/accountData';
import { roomSummary } from './fixtures';
import { MockBackend, ValueFixture, backendError } from './mockBackend';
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

/** Everything a page wrote, and what it can read back. */
export class SettingsWorld {
  readonly backend: MockBackend;

  private readonly data = new Map<string, JsonValue>();

  private readonly dataFixtures = new Map<string, ValueFixture<'accountData'>[]>();

  /** The address each account's homeserver knows, and whether it mails there. */
  readonly email: Record<string, { address?: string; mails: boolean }> = {
    [MIKA]: { address: 'mika@harbor.example', mails: false },
    [STUDIO]: { mails: false },
    [OWL]: { mails: false },
  };

  constructor(several: boolean) {
    this.backend = new MockBackend({ account: MIKA, capabilities: ['mediaPrefetch'] });
    const { backend } = this;
    // The page's own list of accounts is open already: it hears of these.
    backend.fixture('accounts', {}, null)?.reset(several ? ACCOUNTS : [ACCOUNTS[1]]);
    ACCOUNTS.forEach(({ account: id }) => {
      backend.keyed('rooms', {}, ROOMS[id], id);
      backend.value('blockedMentions', {}, { users: [] }, id);
      backend.value(
        'searchIndex',
        {},
        {
          enabled: id !== OWL,
          settled: true,
          roomsKnown: true,
          rooms: [],
          stamp: { revision: 0, session: id },
          withheld: 0,
        },
        id
      );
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

    backend.onStream('accountData', ({ type }, id = MIKA) => {
      const key = `${id} ${type}`;
      const fixture = new ValueFixture<'accountData'>(backend, this.data.get(key) ?? null);
      this.dataFixtures.set(key, [...(this.dataFixtures.get(key) ?? []), fixture]);
      return fixture;
    });
    this.answer();
  }

  /** Global account data, as another device or this page writes it. */
  write(id: string, type: string, content: JsonValue) {
    const key = `${id} ${type}`;
    this.data.set(key, content);
    this.dataFixtures.get(key)?.forEach((fixture) => fixture.set(content));
  }

  read(id: string, type: string): JsonValue | undefined {
    return this.data.get(`${id} ${type}`);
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

  /** Has the backend refuse a command with these words. */
  refuse(method: CommandName, message: string) {
    this.backend.handle(method, () => {
      throw backendError('network', message);
    });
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
