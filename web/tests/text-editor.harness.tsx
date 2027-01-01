// The message box with its completions, formatting toolbar and keys on the
// mock backend: the room's own composer in a small invented room. What stands
// in the box and where the caret is are read through `window.textEditor`.
//
// `?theme=` is `dark` or `light`. `?view=pieces` shows a box that holds every
// kind of block, format and piece instead, `?view=plain` an empty one with
// nothing around it, and `?view=frame` one with all its places filled and the
// placeholder of a room without a box. `?view=edit` shows the box in which a
// message is edited where it stands. `?few` leaves the room with nobody
// but the account, no emoji written yet and no other rooms.

import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import {
  OverlayContainerProvider,
  PopOutContainerProvider,
  TooltipContainerProvider,
  configClass,
  varsClass,
} from 'folds';
import { getDefaultStore, useSetAtom } from 'jotai';
import { Descendant, Editor, Range, Transforms } from 'slate';
import { ELEMENT_TO_NODE } from 'slate-dom';
import { ReactEditor } from 'slate-react';
import '@fontsource/inter/variable.css';
import 'folds/dist/style.css';
import '../src/index.css';
import {
  BlockType,
  CustomEditor,
  Toolbar,
  createCommandElement,
  createEmoticonElement,
  createMentionElement,
  startEditorWith,
  useEditor,
} from '../src/app/components/editor';
import type { CustomElement } from '../src/app/components/editor/slate';
import { RoomInput } from '../src/app/features/room/RoomInput';
import { MessageEditor } from '../src/app/features/room/message/MessageEditor';
import { RoomInputPlaceholder } from '../src/app/features/room/RoomInputPlaceholder';
import { parseTimestampFlag } from '../src/app/hooks/useCommands';
import { useComposingCheck, useCompositionEndTracking } from '../src/app/hooks/useComposingCheck';
import { MediaConfigProvider } from '../src/app/hooks/useMediaConfig';
import { ScreenSizeProvider, useScreenSize } from '../src/app/hooks/useScreenSize';
import { ThemeContextProvider, ThemeKind, getTheme } from '../src/app/hooks/useTheme';
import { makeHiddenMediaAtom } from '../src/app/state/hiddenMedia';
import { HiddenMediaProvider } from '../src/app/state/hooks/hiddenMedia';
import { mDirectAtom } from '../src/app/state/mDirectList';
import { outboxAtom } from '../src/app/state/outbox/outbox';
import { allRoomsAtom } from '../src/app/state/room-list/roomList';
import { draftKey, roomIdToReplyDraftAtomFamily } from '../src/app/state/room/roomInputDrafts';
import { escapeTaken } from '../src/app/utils/escapeTaken';
import { installTouchFocusGuard } from '../src/app/utils/touchFocusGuard';
import { useAccount, useRetainStream, useSignIn } from '../src/backend/hooks';
import type { EventItem, Member, TimelineItem, UserRecency } from '../src/backend/protocol.gen';
import {
  MockBackend,
  MockBackendProvider,
  exposeMockBackend,
  fixtureMediaClient,
} from './support/mockBackend';
import { eventItem, member, roomDetails, roomSummary } from './support/fixtures';
import { disabledOpacity, themeValue } from './support/themeProbe';

const params = new URLSearchParams(window.location.search);
const theme = getTheme(
  undefined,
  params.get('theme') === 'light' ? ThemeKind.Light : ThemeKind.Dark
);
document.documentElement.classList.add(theme.id);
document.body.classList.add(configClass, varsClass);
installTouchFocusGuard();

const view = params.get('view') ?? 'room';
const few = params.has('few');
const ME = '@robin:example.org';
const roomId = '!hall:example.org';
const backend = new MockBackend({ account: ME, displayName: 'Robin Vale' });

// --- The invented room -----------------------------------------------------

const hall = roomSummary({
  roomId,
  name: 'Town Hall',
  canonicalAlias: '#hall:example.org',
  recencyTs: 9000,
  joinRule: 'invite',
});
const rooms = few
  ? [hall]
  : [
      hall,
      roomSummary({
        roomId: '!garden:example.org',
        name: 'Garden Club',
        canonicalAlias: '#garden:example.org',
        recencyTs: 8000,
        joinRule: 'public',
      }),
      roomSummary({ roomId: '!attic:example.org', name: 'Attic', recencyTs: 7000 }),
      roomSummary({ roomId: '!dov:example.org', name: 'Dov Ashby', isDirect: true, recencyTs: 6 }),
      ...Array.from({ length: 25 }, (_, index) =>
        roomSummary({
          roomId: `!shed${index}:example.org`,
          name: `Shed ${index}`,
          canonicalAlias: `#shed${index}:example.org`,
          recencyTs: 5000 - index,
        })
      ),
    ];
backend.keyed('rooms', {}, rooms);
getDefaultStore().set(allRoomsAtom, {
  type: 'INITIALIZE',
  rooms: rooms.map((room) => room.roomId),
});
getDefaultStore().set(mDirectAtom, {
  type: 'UPDATE',
  rooms: new Set(rooms.filter((room) => room.isDirect).map((room) => room.roomId)),
});

const room = backend.value(
  'room',
  { roomId },
  roomDetails(hall, {
    creators: ['@ada:example.org'],
    powerLevels: { users: { '@ada:example.org': 100, [ME]: 50 }, events_default: 0 },
    ownPowerLevel: 50,
  })
);
const people = few
  ? [member({ userId: ME, displayName: 'Robin Vale' })]
  : [
      member({ userId: ME, displayName: 'Robin Vale' }),
      member({ userId: '@ada:example.org', displayName: 'Ada Quill' }),
      member({ userId: '@bram:example.org', displayName: 'Bram Tenfold' }),
      member({ userId: '@adrian:example.net', displayName: 'Zoë' }),
      member({ userId: '@nameless:example.org' }),
      member({ userId: '@edda:example.org', displayName: 'Edda Finch', membership: 'invited' }),
      member({ userId: '@gone:example.org', displayName: 'Gone Away', membership: 'left' }),
      member({ userId: '@out:example.org', displayName: 'Outcast', membership: 'banned' }),
      ...Array.from({ length: 25 }, (_, index) =>
        member({ userId: `@guest${index}:example.org`, displayName: `Guest ${index}` })
      ),
    ];
const members = backend.keyed('members', { roomId }, people);
const recency = backend.value('mentionRecency', { roomId }, []);
backend.value('replacedPeople', { roomId }, []);
backend.value(
  'recentEmoji',
  {},
  { reaction: [], message: few ? [] : [{ key: '👋' }, { key: '🌱' }] }
);
backend.onStream('accountData', () => backend.value('accountData', { type: 'none' }, null));
backend.keyed('roomState', { roomId, type: 'im.ponies.room_emotes' }, [
  {
    stateKey: 'hall',
    sender: '@ada:example.org',
    ts: 1,
    eventId: '$pack',
    content: {
      pack: { display_name: 'Hall', usage: ['emoticon'] },
      images: { hallwave: { url: 'mxc://example.org/hallwave' } },
    },
  },
  ...['first', 'second'].map((stateKey) => ({
    stateKey,
    sender: '@ada:example.org',
    ts: 1,
    eventId: `$${stateKey}`,
    content: {
      pack: { display_name: stateKey, usage: ['emoticon'] },
      images: { twinleaf: { url: 'mxc://example.org/twinleaf' } },
    },
  })),
]);
backend.keyed('roomState', { roomId, type: 'in.cinny.room.power_level_tags' }, []);
backend.handle('room.prepareToEncrypt', async () => false);
backend.handle('room.setTyping', async () => null);
/** The servers that know a room, answered once the suite lets them be. */
const via: { held: boolean; waiting: (() => void)[] } = { held: false, waiting: [] };
backend.handle('room.via', async () => {
  if (via.held) {
    await new Promise<void>((resolve) => {
      via.waiting.push(resolve);
    });
  }
  return ['example.org', 'example.net'];
});

// --- What the suites read and do --------------------------------------------

const shown: { editor?: Editor; changes: number; renders: number } = { changes: 0, renders: 0 };
const open = (): Editor => {
  // The box in which a message is edited keeps its editor to itself.
  const field = document.querySelector<HTMLElement>('[data-slate-editor]');
  const editor = shown.editor ?? (field && ELEMENT_TO_NODE.get(field));
  if (!editor || !Editor.isEditor(editor)) throw new Error('No editor is shown');
  return editor;
};
const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/**
 * A block in short: `p`, `h1`, `ol`, `ul`, `quote` or `code`, with its lines.
 * In a line, `[emoji 🌱]` and `[mention @ada:example.org]` are pieces.
 */
type Short = [string, ...string[]];
const inline = (text: string) =>
  text.split(/(\[(?:emoji|mention) [^\]]+\])/).map((part) => {
    const [, kind, key] = part.match(/^\[(emoji|mention) ([^\]]+)\]$/) ?? [];
    if (kind === 'emoji') return createEmoticonElement(key, 'emoji');
    if (kind === 'mention') return createMentionElement(key, key, false);
    return { text: part };
  });
const LINES = {
  ol: [BlockType.OrderedList, BlockType.ListItem],
  ul: [BlockType.UnorderedList, BlockType.ListItem],
  quote: [BlockType.BlockQuote, BlockType.QuoteLine],
  code: [BlockType.CodeBlock, BlockType.CodeLine],
} as const;
const long = ([kind, ...texts]: Short): CustomElement => {
  if (kind === 'p') return { type: BlockType.Paragraph, children: inline(texts[0]) };
  if (kind in LINES) {
    const [type, child] = LINES[kind as keyof typeof LINES];
    return {
      type,
      children: texts.map((text) => ({ type: child, children: inline(text) })),
    } as CustomElement;
  }
  const level = Number(kind.slice(1)) as 1 | 2 | 3;
  return { type: BlockType.Heading, level, children: inline(texts[0]) };
};
const NAMES: Partial<Record<BlockType, string>> = {
  [BlockType.Paragraph]: 'p',
  [BlockType.OrderedList]: 'ol',
  [BlockType.UnorderedList]: 'ul',
  [BlockType.BlockQuote]: 'quote',
  [BlockType.CodeBlock]: 'code',
};
/** A line's words, with `[mention @ada:example.org]` for a piece in it. */
const words = (nodes: Descendant[]): string =>
  nodes
    .map((node) => {
      if ('text' in node) return node.text;
      if (node.type === BlockType.Mention) return `[mention ${node.id}]`;
      if (node.type === BlockType.Emoticon) return `[emoji ${node.key}]`;
      if (node.type === BlockType.Command) return `[command ${node.command}]`;
      return words(node.children);
    })
    .join('');
const short = (node: Descendant): Short => {
  if ('text' in node) return ['text', node.text];
  if (node.type === BlockType.Heading) return [`h${node.level}`, words(node.children)];
  const name = NAMES[node.type] ?? node.type;
  if (name === 'p') return [name, words(node.children)];
  return [
    name,
    ...node.children.map((child) => ('text' in child ? child.text : words(child.children))),
  ];
};

let freeEscapes = 0;
window.addEventListener('keydown', (evt) => {
  if (evt.key === 'Escape' && !escapeTaken(evt)) freeEscapes += 1;
});

const textEditor = {
  themeValue,
  disabledOpacity,
  /** What the box holds, in short. */
  holds: () => open().children.map(short),
  /** What the box holds, node by node. */
  children: () => clone(open().children),
  marks: () => Object.keys(Editor.marks(open()) ?? {}).filter((mark) => mark !== 'text'),
  /** The selection as block, line and character numbers. */
  selection: () => clone(open().selection),
  /** Fills the box; the caret goes to `at`, by default to the end. */
  fill(blocks: Short[], at?: { path: number[]; offset: number }) {
    const editor = open();
    Editor.withoutNormalizing(editor, () => {
      editor.children.slice().forEach(() => Transforms.removeNodes(editor, { at: [0] }));
      Transforms.insertNodes(editor, blocks.map(long), { at: [0] });
    });
    Transforms.select(editor, at ?? Editor.end(editor, []));
    editor.history = { undos: [], redos: [] };
    ReactEditor.focus(editor);
  },
  /** Gives the box the focus, as the app does for a reply. */
  focus: () => ReactEditor.focus(open()),
  select(anchor: { path: number[]; offset: number }, focus: { path: number[]; offset: number }) {
    Transforms.select(open(), { anchor, focus });
  },
  collapsed: () => {
    const { selection } = open();
    return selection !== null && Range.isCollapsed(selection);
  },
  insertEmoji: (key: string, shortcode: string) =>
    open().insertNode(createEmoticonElement(key, shortcode)),
  /** The contents of the messages handed over for sending; nothing here takes them on. */
  sent: () =>
    getDefaultStore()
      .get(outboxAtom)
      .map(({ text }) => clone(text?.content ?? {})),
  /** Each time the room was told that the account writes, or no longer does. */
  typing: () => backend.callsOf('room.setTyping').map(({ typing }) => typing),
  /** The presses of Escape that nothing used: each reads the room. */
  freeEscapes: () => freeEscapes,
  setRecency: (users: UserRecency[]) => recency.set(users),
  addMember: (userId: string, displayName: string, membership: Member['membership'] = 'joined') =>
    members.upsert(member({ userId, displayName, membership })),
  /** A room one is in, of which nothing is known yet. */
  addUnknownRoom(roomId: string) {
    const store = getDefaultStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [...store.get(allRoomsAtom), roomId] });
  },
  /** Fills the room with many people, and somebody called Guy after them. */
  addCrowd: () =>
    members.reset([
      ...people,
      ...Array.from({ length: 40_000 }, (_, index) =>
        member({ userId: `@crowd${index}:example.org`, displayName: `Gull ${index}` })
      ),
      member({ userId: '@guy:example.org', displayName: 'Guy' }),
    ]),
  /** Whether the account may start polls here. */
  allowPolls: (allowed: boolean) =>
    room.set(
      roomDetails(hall, {
        creators: ['@ada:example.org'],
        powerLevels: {
          users: { '@ada:example.org': 100, [ME]: 50 },
          events_default: 0,
          events: allowed ? {} : { 'org.matrix.msc3381.poll.start': 100 },
        },
        ownPowerLevel: 50,
      })
    ),
  holdVia() {
    via.held = true;
  },
  answerVia() {
    via.held = false;
    via.waiting.splice(0).forEach((answer) => answer());
  },
  shown,
  parseTimestampFlag,
};

declare global {
  interface Window {
    textEditor: typeof textEditor;
    /** What the check for a press of an input method said of each press. */
    composingSaid: boolean[];
    setReadOnly: (readOnly: boolean) => void;
    /** Edits a message of the account in the room's box, as on a phone: a list, or this HTML. */
    startEdit: (html?: string) => void;
    /** Chooses a message to reply to. */
    startReply: () => void;
    /** Turns the box of `?view=scopes` to another scope. */
    setScope: (scope: string) => void;
    /** How many editors that box has had so far, and what it holds. */
    scopeSays: () => { made: number; holds: Short[] };
  }
}
window.textEditor = textEditor;
exposeMockBackend(backend);

// --- What is shown ------------------------------------------------------------

const ownMessage = (html: string, body = html.replace(/<[^>]*>/g, '')) =>
  eventItem({
    id: 'own',
    eventId: '$own',
    sender: ME,
    isOwn: true,
    editable: true,
    body: {
      t: 'message',
      eventType: 'm.room.message',
      content: {
        msgtype: 'm.text',
        body,
        format: 'org.matrix.custom.html',
        formatted_body: html,
      },
    },
  }) as Extract<TimelineItem, { kind: 'event' }>;
const OWN_MESSAGE = ownMessage('<ul><li>one</li><li>two</li></ul>', '- one\n- two');

function Room() {
  const editor = useEditor(roomId);
  const dropZone = useRef<HTMLDivElement>(null);
  const [editItem, setEditItem] = useState<EventItem>();
  const setReply = useSetAtom(
    roomIdToReplyDraftAtomFamily(draftKey(ME, roomId, undefined, useSignIn()))
  );
  shown.editor = editor;
  useEffect(() => {
    Object.assign(window, {
      startEdit: (html?: string) => setEditItem(html ? ownMessage(html) : OWN_MESSAGE),
      startReply: () => setReply({ userId: '@ada:example.org', eventId: '$said', body: 'Said' }),
    });
  }, [setReply]);
  return (
    <div
      ref={dropZone}
      style={{ marginTop: 'auto', padding: '0 16px 24px' }}
      data-testid="composer"
    >
      <RoomInput
        editor={editor}
        fileDropContainerRef={dropZone}
        roomName="Town Hall"
        roomId={roomId}
        direct={false}
        showHidden={false}
        canSend
        editItem={editItem}
        editScope="harness"
        onEdit={setEditItem}
      />
    </div>
  );
}

/** The box in which a message is edited where it stands. */
function EditBox() {
  const [editing, setEditing] = useState(true);
  // The composer beside it has the people of the room there by the first `@`.
  useRetainStream('members', { roomId }, useAccount());
  return editing ? (
    <MessageEditor
      roomId={roomId}
      focus={{ t: 'live' }}
      showHidden={false}
      item={OWN_MESSAGE}
      onCancel={() => setEditing(false)}
    />
  ) : (
    <p>No edit is open</p>
  );
}

const PIECES: Descendant[] = [
  {
    type: BlockType.Paragraph,
    children: [
      { text: '' },
      createCommandElement('me'),
      { text: ' and ' },
      createCommandElement('shrug'),
      { text: '' },
    ],
  },
  {
    type: BlockType.Paragraph,
    children: [
      { text: 'plain ' },
      { text: 'bold', bold: true },
      { text: ' ' },
      { text: 'italic', italic: true },
      { text: ' ' },
      { text: 'underlined', underline: true },
      { text: ' ' },
      { text: 'struck', strikeThrough: true },
      { text: ' ' },
      { text: 'code', code: true },
      { text: ' ' },
      { text: 'hidden', spoiler: true },
      { text: ' ' },
      {
        text: 'all',
        bold: true,
        italic: true,
        underline: true,
        strikeThrough: true,
        code: true,
        spoiler: true,
      },
    ] as never,
  },
  {
    type: BlockType.Paragraph,
    children: [
      { text: '' },
      createMentionElement('@ada:example.org', '@Ada Quill', false),
      { text: ' ' },
      createMentionElement(ME, '@Robin Vale', true),
      { text: ' ' },
      createMentionElement('!attic:example.org', '#Attic', false, undefined, [
        'example.org',
        'example.net',
      ]),
      { text: ' ' },
      createEmoticonElement('🌱', 'seedling'),
      { text: ' ' },
      createEmoticonElement('mxc://example.org/hallwave', 'hallwave'),
      { text: '' },
    ],
  },
  ...(
    [
      ['h1', 'Heading one'],
      ['h2', 'Heading two'],
      ['h3', 'Heading three'],
      ['quote', 'A quoted', 'line'],
      ['code', 'let a = 1;', '  let b = 2;'],
      ['ol', 'first', 'second'],
      ['ul', 'one', 'two'],
      ['p', 'The end'],
    ] as Short[]
  ).map(long),
];

/** One box, plain or with its places filled, and how often it was drawn. */
function Box({ filled }: { filled: boolean }) {
  const editor = useEditor();
  const [start] = useState(() => {
    if (view !== 'pieces') return undefined;
    startEditorWith(editor, PIECES);
    return editor.children;
  });
  shown.editor = editor;
  const [readOnly, setReadOnly] = useState(false);
  useEffect(() => {
    Object.assign(window, { setReadOnly });
  }, []);
  return (
    <CustomEditor
      editableName="Box"
      editor={editor}
      initialValue={start}
      placeholder="Write here"
      readOnly={readOnly}
      maxHeight={filled ? '100px' : undefined}
      onChange={() => {
        shown.changes += 1;
      }}
      top={filled && <div data-testid="top">top</div>}
      before={filled && <span data-testid="before">+</span>}
      after={filled && <span data-testid="after">x</span>}
      bottom={
        filled && (
          <div data-testid="bottom">
            <Toolbar />
          </div>
        )
      }
    />
  );
}

/** A field that says of each press whether an input method had it. */
function Composing({ threshold }: { threshold?: number }) {
  useCompositionEndTracking();
  const isComposing = useComposingCheck(
    threshold === undefined ? undefined : { compositionEndThreshold: threshold }
  );
  return (
    <input
      aria-label="Composing"
      onKeyDown={(evt) => {
        window.composingSaid.push(isComposing(evt));
      }}
    />
  );
}

/** Two boxes whose editors belong to a scope the suite names. */
function Scopes() {
  const [scope, setScope] = useState('one');
  const editor = useEditor(scope);
  const seen = useRef<Editor[]>([]);
  if (!seen.current.includes(editor)) seen.current.push(editor);
  useEffect(() => {
    Object.assign(window, {
      setScope,
      scopeSays: () => ({ made: seen.current.length, holds: editor.children.map(short) }),
    });
  }, [editor]);
  return <CustomEditor key={scope} editor={editor} placeholder={scope} />;
}

function View() {
  if (view === 'room') return <Room />;
  if (view === 'edit') return <EditBox />;
  if (view === 'composing') {
    window.composingSaid = [];
    return <Composing threshold={params.has('threshold') ? 50 : undefined} />;
  }
  if (view === 'scopes') return <Scopes />;
  return (
    <div style={{ padding: 16, marginTop: view === 'frame' ? 'auto' : 0 }}>
      <Box filled={view === 'frame'} />
      {view === 'frame' && (
        <RoomInputPlaceholder
          data-testid="placeholder"
          className="given"
          style={{ marginTop: 16 }}
          alignItems="Center"
        >
          You cannot write here
        </RoomInputPlaceholder>
      )}
    </div>
  );
}

function Page() {
  const screenSize = useScreenSize();
  const portal = document.getElementById('portalContainer') ?? undefined;
  return (
    <TooltipContainerProvider value={portal}>
      <PopOutContainerProvider value={portal}>
        <OverlayContainerProvider value={portal}>
          <ScreenSizeProvider value={screenSize}>
            <ThemeContextProvider value={theme}>
              <MediaConfigProvider value={{ 'm.upload.size': 50_000_000 }}>
                <View />
              </MediaConfigProvider>
            </ThemeContextProvider>
          </ScreenSizeProvider>
        </OverlayContainerProvider>
      </PopOutContainerProvider>
    </TooltipContainerProvider>
  );
}

const container = document.getElementById('root');
if (!container) throw new Error('Missing test root');
createRoot(container).render(
  <MemoryRouter>
    <MockBackendProvider backend={backend} media={fixtureMediaClient(ME)}>
      <HiddenMediaProvider value={makeHiddenMediaAtom(ME)}>
        <Page />
      </HiddenMediaProvider>
    </MockBackendProvider>
  </MemoryRouter>
);
