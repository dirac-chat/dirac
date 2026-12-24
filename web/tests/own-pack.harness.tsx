// The button that copies an emoji or a sticker into the user's own pack, in
// each view that has it: a message's reactions, its emojis, a sticker's menu
// and the board. The harness plays a homeserver behind them, which has the
// pack, takes the uploads, and tells the device of the pack once it "syncs".
// The suite answers for the pictures themselves (`/__media/`).
//
// `?phone` gives the page a phone's layout, whatever its width.

import React, { useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { Provider as JotaiProvider, createStore } from 'jotai';
import {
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
import { Drawer } from '../src/app/components/drawer/Drawer';
import { DrawerOrModal } from '../src/app/components/drawer/DrawerOrModal';
import { MessageEmojisItem } from '../src/app/features/room/message/MessageEmojisItem';
import { MessageStickerItem } from '../src/app/features/room/message/MessageStickerItem';
import { MessageViewerRenderer } from '../src/app/features/room/message/MessageViewerRenderer';
import { ReactionViewer } from '../src/app/features/room/reaction-viewer/ReactionViewer';
import { CapabilitiesProvider } from '../src/app/hooks/useCapabilities';
import { ClientConfigProvider } from '../src/app/hooks/useClientConfig';
import { ScreenSize, ScreenSizeProvider } from '../src/app/hooks/useScreenSize';
import { ThemeKind, getTheme } from '../src/app/hooks/useTheme';
import { makeHiddenMediaAtom } from '../src/app/state/hiddenMedia';
import { HiddenMediaProvider } from '../src/app/state/hooks/hiddenMedia';
import { noticesAtom } from '../src/app/state/notices';
import { AccountDataEvent } from '../src/types/matrix/accountData';
import { MATRIX_SPOILER_PROPERTY_NAME } from '../src/types/matrix/common';
import type { EventItem, JsonValue } from '../src/backend/protocol.gen';
import {
  Deferred,
  MockBackend,
  MockBackendProvider,
  backendError,
  deferred,
  exposeMockBackend,
  fixtureMediaClient,
} from './support/mockBackend';
import { PackContent, eventItem, member, roomSummary, textBody } from './support/fixtures';

const params = new URLSearchParams(window.location.search);
const size = params.has('phone') ? ScreenSize.Mobile : ScreenSize.Desktop;
document.body.classList.add(configClass, varsClass);
document.documentElement.classList.add(getTheme(undefined, ThemeKind.Dark).id);

const ROOM = '!club:example.org';
const ADA = '@ada:example.org';
const PACK = AccountDataEvent.PoniesUserEmotes;
const theirs = (name: string) => `mxc://elsewhere.example/${name}`;

const backend = new MockBackend({ account: '@me:example.org' });
backend.keyed('rooms', {}, [roomSummary({ roomId: ROOM, name: 'Tea Club' })]);
backend.keyed('members', { roomId: ROOM }, [member({ userId: ADA, displayName: 'Ada' })]);
backend.value('recentEmoji', {}, { reaction: [], message: [] });
backend.value('accountData', { type: AccountDataEvent.PoniesEmoteRooms }, null);
backend.keyed('roomState', { roomId: ROOM, type: 'im.ponies.room_emotes' }, [
  {
    stateKey: '',
    sender: ADA,
    content: {
      images: {
        smile: { url: theirs('smile') },
        parrot: { url: theirs('parrot') },
        bird: { url: theirs('bird'), body: 'A small bird', usage: ['sticker'] },
      },
    },
  },
]);

/** The pack as the homeserver has it, and as this device was told of it. */
let kept: JsonValue | undefined;
const told = backend.value('accountData', { type: PACK }, null);
/** Without it the device is not told of what is written. */
let syncs = true;
let writes: JsonValue[] = [];
let uploads: { type: string; size: number; url: string }[] = [];
let failure: 'upload' | 'write' | undefined;
/** While set, uploads wait for it. */
let held: Deferred<void> | undefined;

backend.handle('room.getStates', async ({ roomIds }) =>
  roomIds.map((roomId) => ({ roomId, events: [] }))
);
backend.handle('raw.request', async ({ method, path }) => {
  if (method === 'GET' && path.endsWith(`/account_data/${encodeURIComponent(PACK)}`)) {
    if (kept !== undefined) return kept;
    throw backendError('matrix', 'Not found.', { errcode: 'M_NOT_FOUND', status: 404 });
  }
  if (method === 'GET' && path === '/_matrix/client/v1/media/config') return {};
  if (method === 'GET' && path.endsWith('/joined_rooms')) return { joined_rooms: [ROOM] };
  throw backend.unsupported(`raw.request ${method} ${path}`);
});
backend.handle('account.setData', async ({ type, content }) => {
  if (type !== PACK) throw backend.unsupported(`account.setData ${type}`);
  if (failure === 'write') throw new Error('The homeserver did not answer.');
  writes.push(content);
  kept = content;
  if (syncs) told.set(content);
  return null;
});
backend.handle('media.upload', async ({ file, mimeType }) => {
  const staged = backend.staged.get(file.id);
  if (!staged) throw backend.unsupported(`media.upload of an unstaged file ${file.id}`);
  await held?.promise;
  if (failure === 'upload') throw new Error('The homeserver did not answer.');
  const url = `mxc://example.org/uploaded${uploads.length + 1}`;
  uploads.push({ type: mimeType, size: staged.size, url });
  return { url };
});
exposeMockBackend(backend);

const reacted = eventItem({
  id: 'item-reacted',
  eventId: '$reacted',
  sender: ADA,
  body: textBody('Tea at four?'),
  reactions: ['smile', 'parrot'].map((name) => ({
    key: theirs(name),
    shortcode: name,
    senders: [{ userId: ADA, ts: 1_700_000_000_000, pending: false }],
  })),
}) as EventItem;

const emojiHtml = (name: string) => `<img data-mx-emoticon src="${theirs(name)}" alt=":${name}:">`;
const message = eventItem({
  id: 'item-emojis',
  eventId: '$emojis',
  sender: ADA,
  body: textBody(':smile: :parrot:', {
    format: 'org.matrix.custom.html',
    formatted_body: ['smile', 'parrot'].map(emojiHtml).join(' '),
  }),
}) as EventItem;

const sticker = (content: Record<string, JsonValue>) =>
  eventItem({
    id: 'item-sticker',
    eventId: '$sticker',
    sender: ADA,
    body: { t: 'sticker', eventType: 'm.sticker', content: { body: 'A small bird', ...content } },
  }) as EventItem;
const STICKERS: Record<string, EventItem> = {
  sticker: sticker({ url: theirs('bird') }),
  spoiler: sticker({ url: theirs('bird'), [MATRIX_SPOILER_PROPERTY_NAME]: true }),
  encrypted: sticker({ file: { url: theirs('bird') } }),
};

type View = 'reactions' | 'message' | 'sticker' | 'spoiler' | 'encrypted' | 'board' | 'stickers';
let view: View | undefined;
const listeners = new Set<() => void>();
const show = (next?: View) => {
  view = next;
  listeners.forEach((listener) => listener());
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
let picked: string[] = [];

function Board({ tab }: { tab: EmojiBoardTab }) {
  const board = (
    <EmojiBoard
      tab={tab}
      roomId={ROOM}
      onEmojiSelect={(emoji) => picked.push(emoji)}
      onCustomEmojiSelect={(mxc) => picked.push(mxc)}
      onStickerSelect={(mxc) => {
        picked.push(mxc);
        return false;
      }}
      requestClose={() => show()}
    />
  );
  if (size !== ScreenSize.Mobile) return board;
  return (
    <Drawer open wide scope="board" label="Board" requestClose={() => show()}>
      {board}
    </Drawer>
  );
}

function Harness() {
  const shown = useSyncExternalStore(subscribe, () => view);
  const close = () => show();
  return (
    <ScreenSizeProvider value={size}>
      <main style={{ padding: 16 }}>
        {shown === 'reactions' && (
          <DrawerOrModal open requestClose={close} scope="reactions" label="Reactions">
            <ReactionViewer roomId={ROOM} item={reacted} requestClose={close} />
          </DrawerOrModal>
        )}
        {shown === 'message' && (
          <MessageEmojisItem roomId={ROOM} item={message} onClose={() => undefined} />
        )}
        {shown && STICKERS[shown] && (
          <div data-testid="menu">
            <MessageStickerItem roomId={ROOM} item={STICKERS[shown]} onClose={() => undefined} />
          </div>
        )}
        {shown === 'board' && <Board tab={EmojiBoardTab.Emoji} />}
        {shown === 'stickers' && <Board tab={EmojiBoardTab.Sticker} />}
        <MessageViewerRenderer />
      </main>
    </ScreenSizeProvider>
  );
}

const store = createStore();
const hiddenMedia = makeHiddenMediaAtom(backend.account);

const api = {
  show,
  /** The pack on the homeserver; `sync` also tells this device. */
  setPack: (content: PackContent | null, sync = true) => {
    kept = content ?? undefined;
    if (sync) told.set(content);
  },
  /** Whether the device is told of what is written; what it missed comes with it. */
  syncing: (on: boolean) => {
    syncs = on;
    if (on) told.set(kept ?? null);
  },
  fail: (what?: typeof failure) => {
    failure = what;
  },
  hold: () => {
    held = deferred();
  },
  release: () => {
    held?.resolve();
    held = undefined;
  },
  hide: (key: string) => store.set(hiddenMedia, { type: 'HIDE', key }),
  unhide: (key: string) => store.set(hiddenMedia, { type: 'SHOW', key }),
  writes: () => writes,
  uploads: () => uploads,
  picked: () => picked,
  notices: () => store.get(noticesAtom).map(({ message: text }) => text),
  forget: () => {
    writes = [];
    uploads = [];
    picked = [];
  },
};
declare global {
  interface Window {
    ownPack: typeof api;
  }
}
window.ownPack = api;

/** A picture's address says which it is, and whether as a thumbnail. */
const media = {
  ...fixtureMediaClient(backend.account),
  mxcUrlToHttp: (mxc: string, width?: number) =>
    mxc.startsWith('mxc://')
      ? `${window.location.origin}/__media/${mxc.slice('mxc://'.length)}${width ? '?small' : ''}`
      : null,
};
const portal = document.getElementById('portalContainer') ?? undefined;
createRoot(document.getElementById('root')!).render(
  <JotaiProvider store={store}>
    <MockBackendProvider backend={backend} media={media}>
      <ClientConfigProvider value={{}}>
        <CapabilitiesProvider value={{}}>
          <TooltipContainerProvider value={portal}>
            <PopOutContainerProvider value={portal}>
              <OverlayContainerProvider value={portal}>
                <HiddenMediaProvider value={hiddenMedia}>
                  <Harness />
                </HiddenMediaProvider>
              </OverlayContainerProvider>
            </PopOutContainerProvider>
          </TooltipContainerProvider>
        </CapabilitiesProvider>
      </ClientConfigProvider>
    </MockBackendProvider>
  </JotaiProvider>
);
