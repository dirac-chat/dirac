// The real app from its very start (`support/realApp.tsx`), with the small
// world of the main view's suites behind it (`support/world.ts`): what the
// page around the rooms does. Its title and icon, its addresses, what it
// remembers over a reload, signing in and out, several accounts, and the
// notifications it asks the browser for.
//
// The address after the `#` is the app's own. In the query, `signedOut`
// starts with nobody signed in, and the password sign-in works for anyone;
// `start` keeps the app from starting (`Start` below), and `config` is the
// file it is set up by, in the place of the usual one.
// What the backend remembers of the account that was open last lies in the
// page's storage, as the device keeps it over a reload.

import type {
  AccountSummary,
  Deliverable,
  Notification as Alert,
} from '../src/backend/protocol.gen';
import { PROTOCOL_VERSION } from '../src/backend/protocol.gen';
import type { WebTransportOptions } from '../src/backend/webTransport';
import { startRealApp } from './support/realApp';
import { CallControl, CallWorld, callControlOf } from './support/callWorld';
import { ME, World, controlOf } from './support/world';

const LAST_OPEN = 'harness-last-open';

const world = new World(window.worldStart);
const { backend } = world;
window.world = controlOf(world);
window.calls = callControlOf(new CallWorld(world, null)) as CallControl;
window.worldAtStart?.forEach(([method, ...given]) => {
  (window.world[method] as (...all: unknown[]) => unknown)(...given);
});

const accounts = backend.fixture('accounts', {}, null)!;
/** The first account as it is while it is signed in. */
const mine: AccountSummary = accounts.all()[0];
if (new URLSearchParams(window.location.search).has('signedOut')) {
  accounts.remove(...accounts.all().map(({ account }) => account));
}

/**
 * How the app finds the browser at its start: `mine` lets it start. Of the
 * file it is set up by: it cannot be had (`noConfig`), does not come yet
 * (`lateConfig`), or a page comes in its place (`pageForConfig`), the host's
 * own error (`errorForConfig`), or nothing the app can use (`emptyConfig`).
 * With `silent` the backend does not answer yet.
 */
type Start =
  | 'mine'
  | 'taken'
  | 'unsupported'
  | 'noConfig'
  | 'lateConfig'
  | 'pageForConfig'
  | 'errorForConfig'
  | 'emptyConfig'
  | 'silent';
const query = new URLSearchParams(window.location.search);
let start = (query.get('start') ?? 'mine') as Start;
/** Those who wait until the start goes another way. */
const waiting = new Set<() => void>();
const until = async (ready: () => boolean): Promise<void> => {
  while (!ready()) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise<void>((resolve) => {
      waiting.add(resolve);
    });
  }
};
let listening: WebTransportOptions | undefined;
let configAsked = 0;

const signedIn = () => accounts.all().filter(({ phase }) => phase !== 'pending');
backend.handle('app.hello', async () => {
  await until(() => start !== 'silent');
  return { protocolVersion: PROTOCOL_VERSION, host: 'web' as const, capabilities: [] };
});
backend.handle('app.state', () => ({
  lastActive: localStorage.getItem(LAST_OPEN) ?? undefined,
  sessionsLeft: [],
  retired: [],
  listedUsers: signedIn().map(({ account }) => account),
  listedSignIns: signedIn().flatMap(({ signIn }) => signIn ?? []),
}));
backend.handle('accounts.setActive', async ({ account }) => {
  localStorage.setItem(LAST_OPEN, account);
  return null;
});

// Signing in and out.
let signIns = 0;
const PENDING = 'pending:slot-new';
backend.handle('accounts.beginLogin', () => {
  accounts.upsert({
    account: PENDING,
    slot: 'slot-new',
    phase: 'pending',
    order: 9,
    sync: 'idle',
    unread: { notifications: 0, mentions: 0 },
  });
  return { account: PENDING };
});
backend.handle('auth.discover', () => ({
  baseUrl: 'https://matrix.example.org',
  versions: ['v1.11'],
  slidingSync: true,
  passwordLogin: true,
  oauth: false,
}));
backend.handle('auth.loginPassword', () => {
  signIns += 1;
  accounts.upsert({ ...mine, signIn: `signed-in-again-${signIns}` });
  accounts.remove(PENDING);
  return { account: ME, deviceId: 'MOCKDEVICE', switched: false, sessionLeft: false };
});
backend.handle('accounts.remove', async ({ account }) => {
  // The page names it by its place on the device.
  const [gone] = accounts.all().filter(({ slot }) => account === `pending:${slot}`);
  accounts.remove(gone?.account ?? account);
  return { sessionEnded: true, neverReached: false };
});

// Whether something is still to be sent: no word of it while `undefined`.
let unsent: boolean | undefined = false;
let tellUnsent: Array<(answer: boolean) => void> = [];
backend.handle('session.anyUnsent', async () =>
  unsent === undefined
    ? new Promise<boolean>((resolve) => {
        tellUnsent.push(resolve);
      })
    : unsent
);

backend.onStream('inView', (params, account, played) =>
  played.value('inView', params, true, account)
);

// Notifications: every one may still be shown until a suite says that its
// message was read, or that its sender's mentions are blocked by now.
const read = new Set<string>();
const quieter = new Map<string, Deliverable>();
backend.handle('notifications.canDeliver', async ({ eventId }) =>
  read.has(eventId) ? null : quieter.get(eventId) ?? {}
);
(['crypto.recover', 'emoji.importUsage', 'session.networkChanged'] as const).forEach((method) =>
  backend.handle(method, async () => null as never)
);

/** A message the backend tells the page of, as a suite writes it. */
type Told = Partial<Alert> & Pick<Alert, 'roomId' | 'eventId' | 'text'>;

const api = {
  /** How the next try to start goes. */
  start(next: Start) {
    start = next;
    const woken = [...waiting];
    waiting.clear();
    woken.forEach((go) => go());
  },
  /** How often the app asked for the file it is set up by. */
  configAsked: () => configAsked,
  /** Whether the start has got as far as its backend. */
  asksBackend: () => listening !== undefined,
  /** The backend waits for another tab, stopped, or was updated by one. */
  waitsFor: (why: 'call' | 'sends' | 'older') => listening?.onBlocked?.(why),
  stops: (error: string) => listening?.onFatal?.('worker', error),
  updated: () => listening?.onUpdated?.(),
  /** The account's homeserver has news: a message its rules notify about. */
  tell(told: Told, account = ME) {
    backend.fixture('notifications', {}, account)?.set({
      sender: '@ada:example.org',
      senderName: 'Ada Quill',
      type: 'm.room.message',
      content: { msgtype: 'm.text', body: told.text },
      sound: true,
      highlight: false,
      ...told,
    });
  },
  /** The message is read by now, here or on another device. */
  read(roomId: string, eventId: string, account = ME) {
    read.add(eventId);
    const room = backend.fixture('rooms', {}, account)?.get(roomId);
    if (room) backend.fixture('rooms', {}, account)?.upsert({ ...room });
  },
  /** The message is deleted. */
  gone(roomId: string, eventId: string, account = ME) {
    read.add(eventId);
    backend.fixture('readElsewhere', {}, account)?.set({ roomId, eventId, seq: 1 });
  },
  /** A thread is read: its messages go one by one, all in the same moment. */
  goneTogether(roomId: string, eventIds: string[], account = ME) {
    eventIds.forEach((eventId) => this.gone(roomId, eventId, account));
  },
  /** Its sender's mentions were blocked since: it goes as an ordinary message. */
  blocked(eventId: string, ordinarySound: boolean) {
    quieter.set(eventId, { ordinarySound });
  },
  /** An invitation comes, or goes again. */
  invite: (roomId: string, name: string) => world.addRoom({ roomId, name, membership: 'invited' }),
  uninvite: (roomId: string) => world.forget(roomId),
  /** Something is still to be sent, or the backend does not say (`null`). */
  unsent(answer: boolean | null) {
    unsent = answer ?? undefined;
    if (answer === null) return;
    tellUnsent.forEach((tell) => tell(answer));
    tellUnsent = [];
  },
  /** The account is signed out of this device by another tab. */
  signedOutElsewhere: (account = ME) => accounts.remove(account),
  /** The account starts again, as after its cache was cleared, or runs again. */
  restarting(on: boolean, account = ME) {
    const summary = accounts.get(account);
    if (summary) accounts.upsert({ ...summary, phase: on ? 'restoring' : 'ready' });
  },
  /** The account's homeserver ended its session. */
  sessionEnded(account = ME) {
    const summary = accounts.get(account);
    if (summary) accounts.upsert({ ...summary, phase: 'failed', attention: 'loggedOut' });
  },
};

declare global {
  interface Window {
    shell: typeof api;
  }
}
window.shell = api;

startRealApp(backend, {
  claim: async () => (start === 'taken' || start === 'unsupported' ? start : 'mine'),
  started: (options) => {
    listening = options;
  },
  config: JSON.parse(query.get('config') ?? 'null') ?? {
    defaultHomeserver: 0,
    homeserverList: ['example.org'],
    allowCustomHomeservers: false,
  },
});
const { fetch } = window;
window.fetch = async (input, init) => {
  if (!String(input).endsWith('/config.json')) return fetch(input, init);
  configAsked += 1;
  await until(() => start !== 'lateConfig');
  if (start === 'noConfig') throw new TypeError('Failed to fetch');
  if (start === 'pageForConfig') {
    return new Response('<!doctype html><title>Dirac</title>', {
      status: 404,
      headers: { 'Content-Type': 'text/html' },
    });
  }
  if (start === 'errorForConfig') return Response.json({ error: 'busy' }, { status: 503 });
  if (start === 'emptyConfig') return Response.json(null);
  return fetch(input, init);
};
