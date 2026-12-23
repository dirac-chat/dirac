// The questions asked at a first start and the one about a large picture, on a
// backend the page keeps in memory, for the suite that checks what the answers
// store and send. `?view=questions` shows the start's questions and
// `?view=picture` the picture's. `with` is JSON that changes what the
// homeserver has (`Setup`), `account` the account shown, `mobile` the narrow
// layout.
import React, { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { Provider, createStore } from 'jotai';
import { configClass, varsClass, OverlayContainerProvider } from 'folds';
import 'folds/dist/style.css';
import '../src/index.css';
import type { Commands, JsonValue } from '../src/backend/protocol.gen';
import type { CommandName } from '../src/backend/client';
import { AccountProvider } from '../src/backend/hooks';
import {
  MockBackend,
  MockBackendProvider,
  ValueFixture,
  backendError,
  exposeMockBackend,
  fixtureMediaClient,
} from './support/mockBackend';
import { roomSummary } from './support/fixtures';
import type { MediaClient } from '../src/app/utils/media/mediaClient';
import { allRoomsAtom } from '../src/app/state/room-list/roomList';
import type { TUploadItem } from '../src/app/state/room/roomInputDrafts';
import { ThemeContextProvider, LightTheme } from '../src/app/hooks/useTheme';
import { ScreenSize, ScreenSizeProvider } from '../src/app/hooks/useScreenSize';
import { ClientConfigProvider } from '../src/app/hooks/useClientConfig';
import { CapabilitiesProvider } from '../src/app/hooks/useCapabilities';
import { MediaConfigProvider } from '../src/app/hooks/useMediaConfig';
import { ClientInitStorageAtom } from '../src/app/pages/client/ClientInitStorageAtom';
import { MediaAutoLoadPrompt } from '../src/app/features/media-auto-load/MediaAutoLoadPrompt';
import { SyncJoinPrompt } from '../src/app/features/sync-across-devices/SyncJoinPrompt';
import { EncUrlPreviewPrompt } from '../src/app/features/room/EncUrlPreviewPrompt';
import { useImageCompression } from '../src/app/features/room/useImageCompression';

/** What a suite may change of what the homeserver and the backend have. */
type Setup = {
  /** The account's data on the homeserver, by event type. */
  accountData?: Record<string, JsonValue>;
};

const params = new URLSearchParams(window.location.search);
const view = params.get('view') ?? 'questions';
const mobile = params.has('mobile');
const me = params.get('account') ?? '@me:test';
const setup = JSON.parse(params.get('with') ?? '{}') as Setup;
const SIGN_IN = 'sign-in-1';
const MIB = 1024 * 1024;

const backend = new MockBackend({ account: me });

/** Commands that fail. */
const failing = new Map<string, string>();

/** Answers a command, unless the suite has it fail. */
const answer = <M extends CommandName>(
  method: M,
  handler: (given: Commands[M]['params']) => Commands[M]['result'] | Promise<Commands[M]['result']>
) =>
  backend.handle(method, async (given) => {
    const reason = failing.get(method);
    if (reason !== undefined) throw backendError('network', reason);
    return handler(given);
  });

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
answer('notifications.muteRoom', () => null);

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
  }
);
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

const VIEWS = { questions: QuestionsView, picture: PictureView };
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
                  <CapabilitiesProvider value={{}}>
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
