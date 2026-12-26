// Changes to the mock world, by name, made before the app starts: the states
// a screen has when it is empty, still loading or failed, and what comes in
// from outside (a call, a verification).

import type { AccountSummary, Session } from '../../src/backend/protocol.gen';
import type { BackendClaim } from '../../src/backend/webTransport.app';
import { fillWithPictures } from './picturesWorld';
import { MockBackend, backendError } from './mockBackend';
import { ME, ROOMS, World, otherAccount } from './mockWorld';

/** What a variation changes of the start itself. */
export type StartVariation = { claim?: () => Promise<BackendClaim> };
type Variation = (backend: MockBackend, world: World) => StartVariation | void;

const never = () => new Promise<never>(() => undefined);
const refused = () => backendError('network', 'The homeserver could not be reached.');
const fails = (): never => {
  throw refused();
};

const changeSession = (backend: MockBackend, fields: Partial<Session>) => {
  const session = backend.fixture('session', {})!;
  session.set({ ...session.get(), ...fields });
};
const changeAccount = (backend: MockBackend, fields: Partial<AccountSummary>) => {
  const accounts = backend.fixture('accounts', {}, null)!;
  accounts.reset(accounts.all().map((account) => ({ ...account, ...fields })));
};
/** Answers one request of the homeserver's own API differently. */
const answerPath = (backend: MockBackend, path: string, answer: () => unknown) => {
  const { handlers } = backend as unknown as {
    handlers: Map<string, (params: { path: string }) => unknown>;
  };
  const before = handlers.get('raw.request')!;
  handlers.set('raw.request', (params) => (params.path.includes(path) ? answer() : before(params)));
};

export const WORLD_VARIATIONS = {
  /** Everybody has a picture, and the talk has emoji of its own. */
  pictures: (backend, world) => fillWithPictures(backend, world, answerPath),
  /** The same with what was said before as well. */
  picturesToo: (backend, world) => fillWithPictures(backend, world, answerPath, true),
  /** The backend does not answer yet. */
  starting: () => ({ claim: never }),
  /** Another tab keeps the backend. */
  openElsewhere: () => ({ claim: () => Promise.resolve('taken' as const) }),
  signedOut: (backend) => {
    backend.fixture('accounts', {}, null)!.reset([]);
  },
  /** The account's session ended on the homeserver. */
  sessionEnded: (backend) => changeAccount(backend, { attention: 'loggedOut' }),
  twoAccounts: (backend) => {
    const other = otherAccount();
    backend.fixture('accounts', {}, null)!.upsert(other);
    // It has nothing but its row: its rooms are not opened.
    const session = backend.fixture('session', {})!.get()!;
    backend.value(
      'session',
      {},
      { ...session, userId: other.account, homeserver: other.homeserver!, roomCount: 0 },
      other.account
    );
    backend.keyed('rooms', {}, [], other.account);
    backend.keyed('spaces', {}, [], other.account);
    backend.value('inView', {}, false, other.account);
    backend.value('verification', {}, null, other.account);
    backend.value('readElsewhere', {}, null, other.account);
  },
  offline: (backend) =>
    changeSession(backend, {
      sync: 'offline',
      unreachable: { code: 'network', message: 'The homeserver could not be reached.' },
    }),
  unverified: (backend) => {
    changeSession(backend, { verified: false, recovery: 'incomplete' });
    changeAccount(backend, { attention: 'verify' });
  },
  /** A first login, before the first sync. */
  roomsLoading: (backend) => {
    changeSession(backend, { roomListLoaded: false });
    backend.fixture('rooms', {})!.reset([]);
    backend.fixture('spaces', {})!.reset([]);
  },
  noRooms: (backend, world) => {
    world.rooms.splice(0);
    backend.fixture('rooms', {})!.reset([]);
    backend.fixture('spaces', {})!.reset([]);
    Object.assign(world.accountData, { 'chat.dirac.pinned_rooms': null });
  },
  timelineLoading: (backend) => {
    backend.withhold('timeline');
  },
  timelineFails: (backend) => {
    backend.withhold('timeline', refused());
  },
  typing: (backend) => {
    backend.onStream('typing', ({ roomId }, account, mock) =>
      mock.value('typing', { roomId }, ['@heron:example.org', '@finch:example.org'], account)
    );
  },
  membersLoading: (backend) => {
    backend.withhold('members');
  },
  threadsLoading: (backend) => {
    backend.withhold('threads');
  },
  noNotifications: (_backend, world) => {
    world.notifications.splice(0);
  },
  notificationsLoading: (backend) => {
    backend.handle('notifications.list', never);
  },
  notificationsFail: (backend) => {
    backend.handle('notifications.list', fails);
  },
  noInvites: (backend) => {
    const rooms = backend.fixture('rooms', {})!;
    rooms.reset(rooms.all().filter((room) => room.membership !== 'invited'));
  },
  exploreLoading: (backend) => answerPath(backend, '/publicRooms', never),
  exploreFails: (backend) => answerPath(backend, '/publicRooms', fails),
  exploreEmpty: (backend) =>
    answerPath(backend, '/publicRooms', () => ({ chunk: [], total_room_count_estimate: 0 })),
  lobbyLoading: (backend) => answerPath(backend, '/hierarchy', never),
  lobbyFails: (backend) => answerPath(backend, '/hierarchy', fails),
  devicesLoading: (backend) => {
    backend.fixture('devices', {})!.set({ devices: [], status: 'checking' });
  },
  devicesFail: (backend) => {
    backend.fixture('devices', {})!.set({ devices: [], status: 'error' });
  },
  searchLoading: (backend) => {
    backend.handle('search.messages', never);
  },
  searchFails: (backend) => {
    backend.handle('search.messages', fails);
  },
  searchEmpty: (backend) => {
    backend.handle('search.messages', () => ({
      results: [],
      stamp: { revision: 1, session: 'mock' },
    }));
  },
  /** A call that goes on in a room, and one that rings. */
  callUnderWay: (backend) => {
    const rooms = backend.fixture('rooms', {})!;
    rooms.upsert({
      ...rooms.get(ROOMS.voice)!,
      hasActiveCall: true,
      call: {
        participants: ['@heron:example.org', '@magpie:example.org'],
        devices: 2,
        mine: false,
        members: ['@heron:example.org', '@magpie:example.org'].map((userId) => ({
          userId,
          deviceId: 'PHONE',
          audioOnly: true,
        })),
      },
    });
  },
  /** Another session asks to be verified. */
  verificationAsked: (backend) => {
    backend.value(
      'verification',
      {},
      {
        flowId: 'flow-1',
        incoming: true,
        otherUserId: ME,
        otherDeviceId: 'OTHERPHONE',
        otherDeviceName: 'Dirac on Android',
        phase: 'requested',
        canScan: false,
        cancelledHere: false,
        keysMismatched: false,
        deviceVerified: false,
        crossed: false,
        expired: false,
      }
    );
  },
  /** The two sessions show their emoji. */
  verificationCompare: (backend) => {
    backend.value(
      'verification',
      {},
      {
        flowId: 'flow-1',
        incoming: true,
        otherUserId: ME,
        otherDeviceId: 'OTHERPHONE',
        otherDeviceName: 'Dirac on Android',
        phase: 'compare',
        canScan: false,
        cancelledHere: false,
        keysMismatched: false,
        deviceVerified: false,
        crossed: false,
        expired: false,
        emojis: [
          ['🐶', 'Dog'],
          ['🌳', 'Tree'],
          ['🔑', 'Key'],
          ['🎁', 'Gift'],
          ['🚂', 'Train'],
          ['📌', 'Pin'],
          ['🍄', 'Mushroom'],
        ].map(([symbol, description]) => ({ symbol, description })),
      }
    );
  },
} satisfies Record<string, Variation>;
