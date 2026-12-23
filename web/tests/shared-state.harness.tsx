// The state many parts of the app read: the room lists, the unread state of
// one room or of several, and a value kept in the browser's storage. A
// component shows one of them at a time, and the page notes every time it is
// drawn and with what, so the suite sees which changes draw it again.
import React from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { Provider, atom, createStore, useAtom } from 'jotai';
import type { RoomSummary } from '../src/backend/protocol.gen';
import type { RoomToParents, RoomToUnread, Unread } from '../src/types/matrix/room';
import type { Rooms } from '../src/app/state/rooms';
import {
  useDirects,
  useOrphanRooms,
  useOrphanSpaces,
  useRecursiveChildRoomScope,
  useRecursiveChildScope,
  useRecursiveChildSpaceScope,
  useSpaceChildren,
  useSpaces,
} from '../src/app/state/hooks/roomSelectors';
import { useRoomUnread, useRoomsUnread } from '../src/app/state/hooks/unread';
import { allRoomsAtom } from '../src/app/state/room-list/roomList';
import { roomToUnreadAtom } from '../src/app/state/room/roomToUnread';
import {
  atomWithLocalStorage,
  getLocalStorageItem,
  setLocalStorageItem,
} from '../src/app/state/utils/atomWithLocalStorage';

const root = createRoot(document.getElementById('root')!);
const store = createStore();

/** Every room there is, a space when its ID says so. */
const rooms: Rooms = {
  get: (roomId) => ({ roomId, isSpace: roomId.startsWith('!space') } as RoomSummary),
  all: () => [],
};

/** How many of the atoms below something on the page listens to. */
let listening = 0;
const listened = () => {
  listening += 1;
  return () => {
    listening -= 1;
  };
};
const roomsAtom = atom(
  (get) => get(allRoomsAtom),
  () => undefined
);
roomsAtom.onMount = listened;
const unreadAtom: typeof roomToUnreadAtom = atom(
  (get) => get(roomToUnreadAtom),
  (_get, set, action) => set(roomToUnreadAtom, action)
);
unreadAtom.onMount = listened;

const KEPT = 'kept@riley:example.org';
let writes = 0;
const keptAtom = atomWithLocalStorage<Set<string>>(
  KEPT,
  (key) => new Set(getLocalStorageItem<string[]>(key, [])),
  (key, value) => {
    writes += 1;
    setLocalStorageItem(key, Array.from(value));
  }
);

/** Another value of the storage, in use while the page shows it or not. */
const besideAtom = atomWithLocalStorage<string>(
  'beside',
  (key) => getLocalStorageItem(key, ''),
  setLocalStorageItem
);

type Drawn = {
  /** What the component got, with sets as sorted lists. */
  value: unknown;
  /** The same number for the very same object, another for another one. */
  object: number;
  /** The same for the selector a space's list was made with. */
  scope?: number;
};
let drawn: Drawn[] = [];
const numbers = new Map<unknown, number>();
const numberOf = (object: unknown): number => {
  const number = numbers.get(object) ?? numbers.size;
  numbers.set(object, number);
  return number;
};
const plain = (value: unknown): unknown => {
  if (value instanceof Set) return Array.from(value).sort();
  if (Array.isArray(value) || typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, part]) => [key, plain(part)]));
};
const note = (value: unknown, scope?: unknown) => {
  drawn.push({
    value: plain(value),
    object: numberOf(value),
    ...(scope ? { scope: numberOf(scope) } : {}),
  });
  return null;
};

type ListProps = { directs: Set<string>; parents: RoomToParents; spaceId: string };

function Home({ directs, parents }: ListProps) {
  return note(useOrphanRooms(rooms, roomsAtom, directs, parents));
}
function People({ directs }: ListProps) {
  return note(useDirects(rooms, roomsAtom, directs));
}
function Rail({ parents }: ListProps) {
  return note(useOrphanSpaces(rooms, roomsAtom, parents));
}
function Spaces() {
  return note(useSpaces(rooms, roomsAtom));
}
function Below({ parents, spaceId }: ListProps) {
  const scope = useRecursiveChildScope(rooms, parents);
  return note(useSpaceChildren(roomsAtom, spaceId, scope), scope);
}
function Searched({ directs, parents, spaceId }: ListProps) {
  const scope = useRecursiveChildRoomScope(rooms, directs, parents);
  return note(useSpaceChildren(roomsAtom, spaceId, scope), scope);
}
function SpacesBelow({ parents, spaceId }: ListProps) {
  const scope = useRecursiveChildSpaceScope(rooms, parents);
  return note(useSpaceChildren(roomsAtom, spaceId, scope), scope);
}
function RoomUnread({ roomId }: { roomId: string }) {
  return note(useRoomUnread(roomId, unreadAtom));
}
function RoomsUnread({ roomIds }: { roomIds: string[] }) {
  return note(useRoomsUnread(roomIds, unreadAtom));
}
/** Several rooms named anew each time the component is drawn. */
function RoomsUnreadNamedAnew({ roomIds }: { roomIds: string[] }) {
  return note(useRoomsUnread([...roomIds], unreadAtom));
}
let setKept: (value: Set<string>) => void = () => undefined;
function Kept() {
  const [kept, set] = useAtom(keptAtom);
  setKept = set;
  return note(kept);
}

const lists = {
  home: Home,
  people: People,
  rail: Rail,
  spaces: Spaces,
  below: Below,
  searched: Searched,
  spacesBelow: SpacesBelow,
};

type View =
  | { list: keyof typeof lists; spaceId?: string }
  | { room: string }
  | { rooms: string[]; namedAnew?: boolean }
  | { kept: true }
  | undefined;

let view: View;
let directs = new Set<string>();
let parents: RoomToParents = new Map();

const shown = () => {
  if (!view) return null;
  if ('list' in view) {
    const List = lists[view.list];
    return <List directs={directs} parents={parents} spaceId={view.spaceId ?? ''} />;
  }
  if ('room' in view) return <RoomUnread roomId={view.room} />;
  if ('rooms' in view) {
    const Sum = view.namedAnew ? RoomsUnreadNamedAnew : RoomsUnread;
    return <Sum roomIds={view.rooms} />;
  }
  return <Kept />;
};

/** Does `change` and tells what it drew before it returned. */
const drawnBy = (change: () => void): Drawn[] => {
  drawn = [];
  flushSync(change);
  return drawn;
};
const draw = () => root.render(<Provider store={store}>{shown()}</Provider>);

const api = {
  /** Shows a list, an unread state or the kept value, or nothing. */
  show: (next: View) =>
    drawnBy(() => {
      view = next;
      draw();
    }),
  /** Draws the page again with nothing changed. */
  again: () => drawnBy(draw),
  joined: (roomIds: string[]) =>
    drawnBy(() => store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: roomIds })),
  directs: (roomIds: string[]) =>
    drawnBy(() => {
      directs = new Set(roomIds);
      draw();
    }),
  parents: (entries: Record<string, string[]>) =>
    drawnBy(() => {
      parents = new Map(
        Object.entries(entries).map(([roomId, spaces]) => [roomId, new Set(spaces)])
      );
      draw();
    }),
  /** Each room's total, highlights and whether it shows in its own row only. */
  unread: (entries: Record<string, [number, number, boolean?]>) =>
    drawnBy(() => {
      const roomToUnread: RoomToUnread = new Map();
      Object.entries(entries).forEach(([roomId, [total, highlight, local]]) => {
        const unread: Unread = { total, highlight, from: null };
        roomToUnread.set(roomId, local ? { ...unread, local } : unread);
      });
      store.set(roomToUnreadAtom, { type: 'SET', roomToUnread });
    }),
  /** Everything drawn since the last change made through here. */
  drawn: () => drawn,
  listening: () => listening,
  stored: () => window.localStorage.getItem(KEPT),
  writes: () => writes,
  /** Keeps `entries`; the name of the error the storage refused them with. */
  keep(entries: string[]): string | undefined {
    drawn = [];
    let refused: string | undefined;
    flushSync(() => {
      try {
        setKept(new Set(entries));
      } catch (error) {
        refused = (error as Error).name;
      }
    });
    return refused;
  },
  /** Puts another stored value to use, as the app does with its settings. */
  beside() {
    store.sub(besideAtom, () => undefined);
  },
  /** Adds `entry` to what is kept, shown or not. */
  add: (entry: string) => store.set(keptAtom, new Set(store.get(keptAtom)).add(entry)),
  /** Fills the storage until it takes nothing more. */
  fill() {
    let size = 1 << 22;
    let at = 0;
    while (size > 0) {
      try {
        window.localStorage.setItem(`fill-${at}`, 'x'.repeat(size));
        at += 1;
      } catch {
        size >>= 1;
      }
    }
  },
  forget: (key = KEPT) => window.localStorage.removeItem(key),
};

declare global {
  interface Window {
    sharedStateTests: typeof api;
  }
}
window.sharedStateTests = api;
