// The settings, the questions asked at a first start and the question about a
// large picture, on a backend the page keeps in memory, for the suites that
// check what they store and what they send. `?view=settings&page=AccountPage`
// opens the settings on a page, `?view=questions` the start's questions and
// `?view=picture` the picture's. `with` is JSON that changes what the
// homeserver and the backend have (`Setup`), `account` the account shown,
// `mobile` the narrow layout and `host` who serves the page (`server` for a
// Dirac server, `desktop` for the desktop app).
import React, { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { Provider, createStore } from 'jotai';
import { configClass, varsClass, OverlayContainerProvider } from 'folds';
import 'folds/dist/style.css';
import '../src/index.css';
import type {
  Capability,
  Commands,
  Deactivated,
  DeletionLook,
  IndexState,
  IndexedRoom,
  JsonValue,
  KeyBackup,
  PrefetchState,
  Session,
} from '../src/backend/protocol.gen';
import type { CommandName } from '../src/backend/client';
import { AccountProvider } from '../src/backend/hooks';
import {
  Deferred,
  MockBackend,
  MockBackendProvider,
  ValueFixture,
  backendError,
  deferred,
  exposeMockBackend,
  fixtureMediaClient,
} from './support/mockBackend';
import { roomSummary } from './support/fixtures';
import type { Capabilities } from '../src/types/matrix/capabilities';
import type { MediaClient } from '../src/app/utils/media/mediaClient';
import { allRoomsAtom } from '../src/app/state/room-list/roomList';
import type { TUploadItem } from '../src/app/state/room/roomInputDrafts';
import { ThemeContextProvider, LightTheme } from '../src/app/hooks/useTheme';
import { ScreenSize, ScreenSizeProvider } from '../src/app/hooks/useScreenSize';
import { ClientConfigProvider } from '../src/app/hooks/useClientConfig';
import { CapabilitiesProvider } from '../src/app/hooks/useCapabilities';
import { MediaConfigProvider } from '../src/app/hooks/useMediaConfig';
import { SettingsModal } from '../src/app/components/SettingsModal';
import { Settings, SettingsPages } from '../src/app/features/settings/Settings';
import { ClientInitStorageAtom } from '../src/app/pages/client/ClientInitStorageAtom';
import { MediaAutoLoadPrompt } from '../src/app/features/media-auto-load/MediaAutoLoadPrompt';
import { SyncJoinPrompt } from '../src/app/features/sync-across-devices/SyncJoinPrompt';
import { EncUrlPreviewPrompt } from '../src/app/features/room/EncUrlPreviewPrompt';
import { useImageCompression } from '../src/app/features/room/useImageCompression';

type Pusher = { app_id: string; pushkey: string; kind: string };

/** What a suite may change of what the homeserver and the backend have. */
type Setup = {
  capabilities?: Capability[];
  /** What the homeserver lets the account change. */
  allowed?: Capabilities;
  displayName?: string;
  avatarUrl?: string;
  /** The account's data on the homeserver, by event type. */
  accountData?: Record<string, JsonValue>;
  blockedMentions?: string[];
  emails?: string[];
  pushers?: Pusher[];
  prefetch?: Partial<PrefetchState['settings']>;
  index?: Partial<IndexState>;
  session?: Partial<Session>;
  /** What the homeserver answers to a deletion of the account. */
  deletion?: Deactivated;
  /** The page of the account's provider that deletes it. */
  deletionPage?: string;
  /** Commands that fail from the start, with what the backend says. */
  failing?: Partial<Record<CommandName, string>>;
};

const params = new URLSearchParams(window.location.search);
const view = params.get('view') ?? 'settings';
const mobile = params.has('mobile');
const me = params.get('account') ?? '@me:test';
const setup = JSON.parse(params.get('with') ?? '{}') as Setup;
const initialPage = SettingsPages[(params.get('page') ?? 'GeneralPage') as 'GeneralPage'];

const SIGN_IN = 'sign-in-1';
const IGNORED = 'm.ignored_user_list';
const MIB = 1024 * 1024;

const backend = new MockBackend({ account: me, capabilities: setup.capabilities });

/** Commands that fail, and commands that wait for the suite. */
const failing = new Map<string, string>(Object.entries(setup.failing ?? {}));
const holding = new Map<string, Deferred<void>>();

/** Answers a command, unless the suite has it fail or wait. */
const answer = <M extends CommandName>(
  method: M,
  handler: (given: Commands[M]['params']) => Commands[M]['result'] | Promise<Commands[M]['result']>
) =>
  backend.handle(method, async (given) => {
    await holding.get(method)?.promise;
    const reason = failing.get(method);
    if (reason !== undefined) throw backendError('network', reason);
    return handler(given);
  });

// --- The account ---
const accounts = backend.fixture('accounts', {}, null)!;
const changeAccount = (change: { displayName?: string; avatarUrl?: string }) =>
  accounts.upsert({ ...accounts.get(me)!, ...change });
accounts.upsert({
  ...accounts.get(me)!,
  signIn: SIGN_IN,
  displayName: setup.displayName ?? 'Me',
  avatarUrl: setup.avatarUrl,
});
answer('profile.refresh', () => null);
answer('profile.setDisplayName', ({ displayName }) => {
  changeAccount({ displayName: displayName || undefined });
  return null;
});
answer('profile.setAvatar', ({ url }) => {
  changeAccount({ avatarUrl: url });
  return null;
});
answer('media.upload', ({ file }) => {
  if (!backend.staged.has(file.id)) throw backend.unsupported(`upload of ${file.id}`);
  return { url: `mxc://test/${file.id}` };
});
answer('media.cancelUpload', () => null);

// --- The account's data ---
const data = new Map<string, JsonValue>(Object.entries(setup.accountData ?? {}));
const entries = backend.keyed(
  'accountDataEvents',
  {},
  [...data].map(([type, content]) => ({ type, content }))
);
backend.onStream(
  'accountData',
  ({ type }) => new ValueFixture<'accountData'>(backend, data.get(type) ?? null)
);
/** The account's data changed, here or on another device. */
const setAccountData = (type: string, content: JsonValue) => {
  data.set(type, content);
  entries.upsert({ type, content });
  backend.fixture('accountData', { type })?.set(content);
  backend.fixture('accountData', { type, afterSync: true })?.set(content);
};
answer('account.setData', ({ type, content }) => {
  setAccountData(type, content);
  return null;
});
const ignored = (): string[] =>
  Object.keys(
    (data.get(IGNORED) as { ignored_users?: Record<string, object> } | undefined)?.ignored_users ??
      {}
  );
const setIgnored = (users: string[]) =>
  setAccountData(IGNORED, {
    ignored_users: Object.fromEntries(users.map((user) => [user, {}])),
  });
answer('user.ignore', ({ userIds }) => {
  setIgnored([...new Set([...ignored(), ...userIds])]);
  return null;
});
answer('user.unignore', ({ userIds }) => {
  setIgnored(ignored().filter((user) => !userIds.includes(user)));
  return null;
});

// --- Notifications ---
const blockedMentions = backend.fixture('blockedMentions', {})!;
blockedMentions.set({ users: setup.blockedMentions ?? [] });
answer('notifications.setBlockedMention', ({ userId, blocked }) => {
  const others = blockedMentions.get().users.filter((user) => user !== userId);
  blockedMentions.set({ users: blocked ? [...others, userId] : others });
  return null;
});
answer('notifications.muteRoom', () => null);
let pushers = setup.pushers ?? [];
answer('raw.request', ({ method, path, body }) => {
  if (method === 'GET' && path === '/_matrix/client/v3/account/3pid') {
    return {
      threepids: (setup.emails ?? []).map((address) => ({ medium: 'email', address })),
    };
  }
  if (method === 'GET' && path === '/_matrix/client/v3/pushers') return { pushers };
  if (method === 'POST' && path === '/_matrix/client/v3/pushers/set') {
    const pusher = body as { app_id: string; pushkey: string; kind: string | null };
    pushers = pushers.filter(({ pushkey }) => pushkey !== pusher.pushkey);
    if (pusher.kind !== null) pushers.push({ ...pusher, kind: pusher.kind });
    return {};
  }
  throw backend.unsupported(`${method} ${path}`);
});

// --- Pre-fetch ---
const pool = (budget: number) => ({ bytes: 0, budget, items: 0 });
const prefetch: PrefetchState = {
  settings: {
    enabled: false,
    pictureStorage: 5 * 1024 * MIB,
    pictureLimit: 20 * MIB,
    videos: false,
    videoLimit: 100 * MIB,
    videoStorage: 5 * 1024 * MIB,
    networkPeriod: 'day',
    largePublicRooms: false,
    ...setup.prefetch,
  },
  used: 0,
  thumbnails: pool(MIB),
  generated: pool(MIB),
  pictures: pool(MIB),
  videos: pool(MIB),
  makesThumbnails: false,
};
answer('prefetch.state', () => prefetch);
answer('prefetch.setSettings', (settings) => {
  prefetch.settings = settings;
  return null;
});
answer('prefetch.clear', () => null);

// --- The search index ---
const indexedRoom = (roomId: string, picked = false): IndexedRoom => ({
  roomId,
  messages: 1,
  picked,
  history: picked ? 'fetching' : 'notPicked',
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
});
const searchIndex = backend.value(
  'searchIndex',
  {},
  {
    roomsKnown: true,
    enabled: true,
    settled: true,
    rooms: [indexedRoom('!indexed:test')],
    stamp: { revision: 1, session: 'harness' },
    withheld: 0,
    ...setup.index,
  }
);
const changeIndex = (change: Partial<IndexState>) =>
  searchIndex.set({ ...searchIndex.get(), ...change });
answer('search.setIndexing', ({ enabled }) => {
  changeIndex({ enabled });
  return null;
});
answer('search.pickRoom', ({ roomId, picked }) => {
  const others = searchIndex.get().rooms.filter((room) => room.roomId !== roomId);
  changeIndex({ rooms: [...others, indexedRoom(roomId, picked)] });
  return null;
});
answer('search.forgetRoom', ({ roomId }) => {
  changeIndex({ rooms: searchIndex.get().rooms.filter((room) => room.roomId !== roomId) });
  return null;
});
answer('search.reset', () => null);

// --- Leaving, deleting and clearing ---
answer('account.clearCache', () => null);
answer('session.syncStalls', () => []);
answer('account.deactivate', (): Deactivated => setup.deletion ?? { t: 'notOffered' });
answer('account.deletionCheck', (): DeletionLook => 'open');
answer(
  'account.finishDeletion',
  (): Deactivated => ({ t: 'closed', recorded: true, removed: true })
);
answer('account.notePageDeletion', () => null);
answer('devices.accountManagement', () => ({
  remove: {},
  deactivate: setup.deletionPage,
  unreachable: false,
}));
answer('accounts.remove', () => {
  accounts.remove(me);
  return { sessionEnded: true, neverReached: false };
});
answer('app.state', () => ({
  sessionsLeft: [],
  retired: [],
  listedUsers: accounts.all().map(({ account }) => account),
  listedSignIns: [],
}));

backend.keyed('rooms', {}, [
  roomSummary({ roomId: '!indexed:test', name: 'Indexed room', encrypted: true }),
  roomSummary({ roomId: '!other:test', name: 'Other room', encrypted: true }),
]);
backend.value(
  'session',
  {},
  {
    userId: me,
    deviceId: 'MOCKDEVICE',
    homeserver: 'https://matrix.example.org',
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
    ...setup.session,
  }
);
backend.value('ownPresence', {}, { presence: 'online', disabled: false, untold: false });
const keyBackup = backend.value(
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
  }
);
/** What a try to back the keys up finds left, if not what the stream shows. */
let keysLeft: number | undefined;
answer('crypto.backUpKeys', () => {
  if (keysLeft !== undefined) keyBackup.set({ ...keyBackup.get(), waiting: keysLeft });
  return { waiting: keyBackup.get().waiting };
});
exposeMockBackend(backend);

/** Media at the homeserver's own addresses, which a new avatar must have. */
const media: MediaClient = {
  ...fixtureMediaClient(me),
  mxcUrlToHttp: (mxc) =>
    `https://matrix.example.org/_matrix/client/v1/media/download/${mxc.slice('mxc://'.length)}`,
};

/** The pictures staged in the `picture` view, as the composer would hold them. */
let staged: TUploadItem[] = [];
let addPictures: (files: File[]) => Promise<void> = async () => undefined;

/** A picture no encoder makes small by itself: noise, as a PNG. */
const noisePicture = async (name: string, side: number): Promise<File> => {
  const canvas = document.createElement('canvas');
  canvas.width = side;
  canvas.height = side;
  const context = canvas.getContext('2d')!;
  const image = context.createImageData(side, side);
  let seed = 1;
  for (let i = 0; i < image.data.length; i += 1) {
    seed = (seed * 48271) % 2147483647;
    image.data[i] = i % 4 === 3 ? 255 : seed % 256;
  }
  context.putImageData(image, 0, 0);
  const blob = await new Promise<Blob | null>((resolve) => {
    canvas.toBlob(resolve, 'image/png');
  });
  return new File([blob!], name, { type: 'image/png' });
};

const settingsHarness = {
  /** Has a command fail with what the backend says, or answer again. */
  fail: (method: CommandName, reason?: string) => {
    if (reason === undefined) failing.delete(method);
    else failing.set(method, reason);
  },
  /** Keeps a command's answers back until `release`. */
  hold: (method: CommandName) => {
    holding.set(method, deferred<void>());
  },
  release: (method: CommandName) => {
    holding.get(method)?.resolve();
    holding.delete(method);
  },
  /** What another device changed in the account's data. */
  setAccountData,
  changeAccount,
  /** What becomes of the message keys on their way to the backup. */
  changeKeyBackup: (change: Partial<KeyBackup>) => keyBackup.set({ ...keyBackup.get(), ...change }),
  /** Has `left` keys wait that the stream tells of only once they are asked about. */
  leaveKeys: (left: number | undefined) => {
    keysLeft = left;
  },
  /** How many keys wait, as the stream shows. */
  keysWaiting: () => keyBackup.get().waiting,
  /** The files the page gave the backend to upload. */
  uploads: () =>
    [...backend.staged].map(([id, file]) => ({ id, type: file.type, size: file.size })),
  /** Attaches pictures of `side` pixels, as picking them in the composer does. */
  attach: async (...sides: number[]) => {
    const files = await Promise.all(
      sides.map((side, index) => noisePicture(`picture-${index + 1}.png`, side))
    );
    await addPictures(files);
  },
  /** Attaches one file as it is, as a picker or a share hands it over. */
  attachFile: (bytes: number[], type: string) =>
    addPictures([new File([new Uint8Array(bytes)], 'photo.jpg', { type })]),
  /** The bytes of what would be sent of the files attached. */
  attachedBytes: () =>
    Promise.all(
      staged.map(async ({ file }) => Array.from(new Uint8Array(await file.arrayBuffer())))
    ),
  /** What would be sent of the pictures attached. */
  attached: () =>
    staged.map(({ file, compression }) => ({
      type: file.type,
      waiting: compression?.held ?? false,
    })),
};
declare global {
  interface Window {
    settingsHarness: typeof settingsHarness;
  }
}
window.settingsHarness = settingsHarness;

function SettingsView() {
  const [open, setOpen] = useState(true);
  return (
    <>
      <output data-testid="settings-state">{open ? 'open' : 'closed'}</output>
      {open && (
        <SettingsModal requestClose={() => setOpen(false)}>
          <Settings initialPage={initialPage} requestClose={() => setOpen(false)} />
        </SettingsModal>
      )}
    </>
  );
}

function QuestionsView() {
  return (
    <>
      <MediaAutoLoadPrompt />
      <SyncJoinPrompt />
      <EncUrlPreviewPrompt encrypted={!params.has('plain')} />
    </>
  );
}

function PictureView() {
  const [items, setItems] = useState<TUploadItem[]>([]);
  const latest = useRef(items);
  const change = (next: TUploadItem[]) => {
    latest.current = next;
    staged = next;
    setItems(next);
  };
  const { buildItems, dialog } = useImageCompression({
    selectedFiles: items,
    findItem: (id) => latest.current.find((item) => item.id === id),
    replaceUploadItem: (id, replace) =>
      change(latest.current.map((item) => (item.id === id ? replace(item) : item))),
    removeItem: (id) => change(latest.current.filter((item) => item.id !== id)),
  });
  addPictures = async (files) => {
    const built = (await buildItems(files)).filter((item) => item !== undefined);
    change([...latest.current, ...built]);
  };
  return (
    <>
      <output data-testid="pictures">{items.length}</output>
      {dialog}
    </>
  );
}

const VIEWS = { settings: SettingsView, questions: QuestionsView, picture: PictureView };
const View = VIEWS[view as keyof typeof VIEWS];

document.body.classList.add(configClass, varsClass);
document.documentElement.classList.add(LightTheme.id);
const store = createStore();
store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: ['!indexed:test', '!other:test'] });

createRoot(document.getElementById('root')!).render(
  <MockBackendProvider backend={backend} media={media}>
    <AccountProvider account={me} signIn={SIGN_IN}>
      <Provider store={store}>
        <MemoryRouter>
          <ThemeContextProvider value={LightTheme}>
            <ScreenSizeProvider value={mobile ? ScreenSize.Mobile : ScreenSize.Desktop}>
              <OverlayContainerProvider value={document.getElementById('portalContainer')!}>
                <ClientConfigProvider value={{}}>
                  <CapabilitiesProvider value={setup.allowed ?? {}}>
                    <MediaConfigProvider value={{ 'm.upload.size': 50 * MIB }}>
                      <ClientInitStorageAtom>
                        <View />
                      </ClientInitStorageAtom>
                    </MediaConfigProvider>
                  </CapabilitiesProvider>
                </ClientConfigProvider>
              </OverlayContainerProvider>
            </ScreenSizeProvider>
          </ThemeContextProvider>
        </MemoryRouter>
      </Provider>
    </AccountProvider>
  </MockBackendProvider>
);
