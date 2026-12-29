// The emoji and sticker board on its own, over a backend the page plays: the
// account's own pack, a pack enabled everywhere, the packs of a room and of
// the space around it. `?theme=` is `dark` or `light`. A suite opens the board
// with the props it wants (`window.emojiBoard.show`) and reads what the board
// told its host (`told`). `?catalog=1` shows a reader of the emoji data
// instead, on a page where no board has loaded that data yet.

import React, { useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { Provider as JotaiProvider, createStore } from 'jotai';
import {
  Box,
  OverlayContainerProvider,
  PopOutContainerProvider,
  TooltipContainerProvider,
  configClass,
  varsClass,
} from 'folds';
import '@fontsource/inter/variable.css';
import 'folds/dist/style.css';
import '../src/index.css';
import '../src/colors.css';
import { EmojiBoard, EmojiBoardTab } from '../src/app/components/emoji-board';
import type { EmojiBoardProps } from '../src/app/components/emoji-board/EmojiBoard';
import { Drawer } from '../src/app/components/drawer/Drawer';
import { CapabilitiesProvider } from '../src/app/hooks/useCapabilities';
import { ClientConfigProvider } from '../src/app/hooks/useClientConfig';
import { ScreenSizeProvider, useScreenSize } from '../src/app/hooks/useScreenSize';
import { ThemeKind, getTheme } from '../src/app/hooks/useTheme';
import type { PackImageReader } from '../src/app/plugins/custom-emoji';
import { getLoadedEmojiCatalog, loadEmojiCatalog, useEmojiCatalog } from '../src/app/plugins/emoji';
import { makeHiddenMediaAtom } from '../src/app/state/hiddenMedia';
import { HiddenMediaProvider } from '../src/app/state/hooks/hiddenMedia';
import { noticesAtom } from '../src/app/state/notices';
import { roomToParentsAtom } from '../src/app/state/room/roomToParents';
import { AccountDataEvent } from '../src/types/matrix/accountData';
import type { EmojiUse } from '../src/backend/protocol.gen';
import {
  KeyedFixture,
  MockBackend,
  MockBackendProvider,
  exposeMockBackend,
  fixtureMediaClient,
} from './support/mockBackend';
import { EmoteRoomsContent, PackContent, roomSummary } from './support/fixtures';
import { themeValue } from './support/themeProbe';

const params = new URLSearchParams(window.location.search);
document.body.classList.add(configClass, varsClass);
document.documentElement.classList.add(
  getTheme(undefined, params.get('theme') === 'light' ? ThemeKind.Light : ThemeKind.Dark).id
);

const ROOM = '!club:example.org';
const SPACE = '!house:example.org';
const EVERYWHERE = '!shed:example.org';

/** The packs of the page before a suite changes them. */
const OWN: PackContent = {
  images: {
    zebra: { url: 'mxc://example.org/zebra', body: 'A striped horse' },
    acorn: { url: 'mxc://example.org/acorn' },
  },
};
const ROOM_PACKS: Record<string, Record<string, PackContent>> = {
  [EVERYWHERE]: {
    tools: {
      pack: { display_name: 'Tools', usage: ['emoticon'] },
      images: { hammer: { url: 'mxc://example.org/hammer' } },
    },
    unused: { images: { rust: { url: 'mxc://example.org/rust' } } },
  },
  [ROOM]: {
    '': { images: { teapot: { url: 'mxc://example.org/teapot' } } },
    stamps: {
      pack: { display_name: 'Stamps', usage: ['sticker'] },
      images: {
        wave: { url: 'mxc://example.org/wave', body: 'Waving' },
        bow: { url: 'mxc://example.org/bow' },
      },
    },
  },
  [SPACE]: {
    '': {
      pack: { display_name: 'House' },
      images: { chimney: { url: 'mxc://example.org/chimney' } },
    },
  },
};
const ENABLED: EmoteRoomsContent = { rooms: { [EVERYWHERE]: { tools: {} } } };

const backend = new MockBackend({ account: '@robin:example.org' });
const rooms = backend.keyed('rooms', {}, [
  roomSummary({ roomId: ROOM, name: 'Tea Club' }),
  roomSummary({ roomId: SPACE, name: 'House', isSpace: true }),
  roomSummary({ roomId: EVERYWHERE, name: 'Shed' }),
]);
const empty = params.get('packs') === 'none';
const own = backend.value(
  'accountData',
  { type: AccountDataEvent.PoniesUserEmotes },
  empty ? null : OWN
);
backend.value('accountData', { type: AccountDataEvent.PoniesEmoteRooms }, empty ? null : ENABLED);
const roomPacks = new Map<string, KeyedFixture<'roomState'>>();
let events = 0;
const stateOf = (stateKey: string, content: PackContent) => {
  // Every change is an event of its own.
  events += 1;
  return { stateKey, content, sender: '@ada:example.org', eventId: `$pack${events}` };
};
backend.onStream('roomState', ({ roomId }) => {
  const packs = empty ? {} : ROOM_PACKS[roomId] ?? {};
  const fixture = new KeyedFixture<'roomState'>(
    backend,
    'stateKey',
    Object.entries(packs).map(([key, content]) => stateOf(key, content))
  );
  roomPacks.set(roomId, fixture);
  return fixture;
});
const recent = backend.value('recentEmoji', {}, { reaction: [], message: [] });
// Once the board is open, the pictures of packs in use are read once.
backend.handle('room.getStates', async ({ roomIds }) =>
  roomIds.map((roomId) => ({ roomId, events: [] }))
);
backend.handle('raw.request', async ({ method, path }) => {
  if (method === 'GET' && path.endsWith('/joined_rooms')) return { joined_rooms: [ROOM] };
  if (method === 'GET' && path.includes('/account_data/')) return {};
  throw backend.unsupported(`raw.request ${method} ${path}`);
});
exposeMockBackend(backend);

/** What the board told its host, in order: the name of the prop and its arguments. */
let told: unknown[][] = [];
const tell =
  (name: string) =>
  (...args: unknown[]) => {
    told.push([name, ...args]);
  };

type Host = 'plain' | 'drawer' | 'panel';
type Shown = Omit<EmojiBoardProps, 'requestClose' | 'tab'> & {
  tab?: `${EmojiBoardTab}`;
  host?: Host;
  /** The host keeps the board although it asks to be closed. */
  stays?: boolean;
  /** The host changes the tab as the board asks. */
  tabs?: boolean;
  /** What the host answers when a sticker was chosen. */
  ownsClosing?: boolean;
};
let shown: Shown | undefined;
const listeners = new Set<() => void>();
const publish = (next: Shown | undefined) => {
  shown = next;
  listeners.forEach((listener) => listener());
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** The name of the first group and how many emoji it has, each time that changes. */
let heads: string[] = [];
const watchHead = () => {
  const host = document.querySelector('[data-testid="host"]');
  if (!host) throw new Error('No board to watch');
  const read = () => {
    const first = host.querySelector('[data-group-id]');
    const name = first?.querySelector('label')?.textContent ?? 'nothing';
    const head = `${name} ${first?.querySelectorAll('button').length ?? 0}`;
    if (heads[heads.length - 1] !== head) heads.push(head);
  };
  heads = [];
  read();
  new MutationObserver(read).observe(host, { childList: true, characterData: true, subtree: true });
};

function Board({ host = 'plain', stays, tabs, ownsClosing, tab: shownTab, ...props }: Shown) {
  const board = (
    <EmojiBoard
      tab={shownTab as EmojiBoardTab | undefined}
      onEmojiSelect={tell('onEmojiSelect')}
      onCustomEmojiSelect={tell('onCustomEmojiSelect')}
      onStickerSelect={(mxc, shortcode, label, image?: PackImageReader) => {
        const chosen = image && { url: image.url, body: image.body };
        told.push(['onStickerSelect', mxc, shortcode, label, chosen]);
        return !!ownsClosing;
      }}
      onTabChange={
        tabs
          ? (tab) => {
              told.push(['onTabChange', tab]);
              publish(shown && { ...shown, tab });
            }
          : undefined
      }
      requestClose={() => {
        told.push(['requestClose']);
        if (!stays) publish(undefined);
      }}
      {...props}
    />
  );
  if (host === 'drawer') {
    return (
      <Drawer open wide scope="emoji-board" requestClose={() => publish(undefined)}>
        {board}
      </Drawer>
    );
  }
  if (host === 'panel') {
    return (
      <div data-testid="panel" style={{ display: 'flex', width: '100%', height: 300 }}>
        {board}
      </div>
    );
  }
  return board;
}

function Harness() {
  const screenSize = useScreenSize();
  const props = useSyncExternalStore(subscribe, () => shown);
  return (
    <ScreenSizeProvider value={screenSize}>
      <Box direction="Column" gap="200" style={{ padding: 16 }}>
        <button type="button" id="before" onClick={() => told.push(['before'])}>
          Before
        </button>
        <div data-testid="host">{props && <Board {...props} />}</div>
      </Box>
    </ScreenSizeProvider>
  );
}

let catalogs: (object | undefined)[] = [];

/** Reads the emoji data as its users do: once `enabled`, or as soon as it is there. */
function CatalogReader() {
  const [enabled, setEnabled] = useState(false);
  const [mounted, setMounted] = useState(true);
  return (
    <>
      <button type="button" onClick={() => setEnabled(true)}>
        Enable
      </button>
      <button type="button" onClick={() => setMounted((value) => !value)}>
        Mount
      </button>
      {mounted && <Catalog enabled={enabled} />}
    </>
  );
}
function Catalog({ enabled }: { enabled: boolean }) {
  const catalog = useEmojiCatalog(enabled);
  catalogs.push(catalog);
  return <output>{catalog ? `${catalog.emojis.length > 1000}` : 'none'}</output>;
}

const store = createStore();
store.set(roomToParentsAtom, {
  type: 'INITIALIZE',
  roomToParents: new Map([[ROOM, new Set([SPACE])]]),
});

const uses = (keys: string[]): EmojiUse[] =>
  keys.map((key) => {
    const [shortcode, mxc] = key.split('=');
    return mxc ? { key: mxc, shortcode } : { key };
  });

const api = {
  themeValue,
  /** Opens the board, or gives the open one other props. */
  show: (props: Shown = {}) => publish({ roomId: ROOM, ...props }),
  hide: () => publish(undefined),
  /** Changes some props of the open board. */
  props: (props: Shown) => publish({ ...shown, ...props }),
  told: () => JSON.parse(JSON.stringify(told)) as unknown[][],
  forget: () => {
    told = [];
  },
  watchHead,
  heads: () => heads,
  setOwnPack: (content: PackContent | null) => own.set(content),
  /** An own pack of this many emoji, `many 0001` and so on. */
  setManyEmoji: (count: number) =>
    own.set({
      images: Object.fromEntries(
        Array.from({ length: count }, (_, index) => {
          const name = `many_${String(index + 1).padStart(4, '0')}`;
          return [name, { url: `mxc://example.org/${name}` }];
        })
      ),
    }),
  setRoomPack: (roomId: string, stateKey: string, content: PackContent) =>
    roomPacks.get(roomId)?.upsert(stateOf(stateKey, content)),
  renameRoom: (roomId: string, name: string) => rooms.upsert(roomSummary({ roomId, name })),
  /** What the backend lists as used most: emoji, or `shortcode=mxc://…`. */
  setRecent: (reaction: string[], message: string[]) =>
    recent.set({ reaction: uses(reaction), message: uses(message) }),
  /** What the page would say above the composer. */
  notices: () => store.get(noticesAtom).map(({ message }) => message),
  /** Keeps what the backend lists as used most back until it is let go. */
  holdRecent: (held: boolean) => (held ? recent.gap() : recent.resume()),
  catalog: {
    loaded: () => getLoadedEmojiCatalog() !== undefined,
    load: () => loadEmojiCatalog().then(({ emojis }) => emojis.length > 1000),
    same: async () => {
      const [one, two] = await Promise.all([loadEmojiCatalog(), loadEmojiCatalog()]);
      return one === two && one === getLoadedEmojiCatalog();
    },
    /** What each render of the reader got: `none`, or the data. */
    renders: () => catalogs.map((catalog) => (catalog ? 'data' : 'none')),
    forget: () => {
      catalogs = [];
    },
  },
};
declare global {
  interface Window {
    emojiBoard: typeof api;
  }
}
window.emojiBoard = api;

const hiddenMedia = makeHiddenMediaAtom(backend.account);
const portal = document.getElementById('portalContainer') ?? undefined;
createRoot(document.getElementById('root')!).render(
  <JotaiProvider store={store}>
    <MockBackendProvider backend={backend} media={fixtureMediaClient(backend.account)}>
      <ClientConfigProvider value={{}}>
        <CapabilitiesProvider value={{}}>
          <TooltipContainerProvider value={portal}>
            <PopOutContainerProvider value={portal}>
              <OverlayContainerProvider value={portal}>
                <HiddenMediaProvider value={hiddenMedia}>
                  {params.has('catalog') ? <CatalogReader /> : <Harness />}
                </HiddenMediaProvider>
              </OverlayContainerProvider>
            </PopOutContainerProvider>
          </TooltipContainerProvider>
        </CapabilitiesProvider>
      </ClientConfigProvider>
    </MockBackendProvider>
  </JotaiProvider>
);
