// What the shared helpers of `src/app/utils` and two shared hooks do in a page:
// the helpers themselves, for the suite to call, and a page that uses the
// hooks and notes what each of its renders was given.
import React, { useLayoutEffect } from 'react';
import { darkTheme, lightTheme } from 'folds';
import { flushSync } from 'react-dom';
import { Root, createRoot } from 'react-dom/client';
import { Provider, createStore } from 'jotai';
import '../src/colors.css';
import * as dom from '../src/app/utils/dom';
import * as keyboard from '../src/app/utils/keyboard';
import { videoStill } from '../src/app/utils/media/filePreview';
import { checkIndexedDBSupport } from '../src/app/utils/featureCheck';
import { useAsyncSearch } from '../src/app/hooks/useAsyncSearch';
import { useAllJoinedRoomsSet } from '../src/app/hooks/useGetRoom';
import { allRoomsAtom } from '../src/app/state/room-list/roomList';
import { prepareAttachment } from '../src/app/features/room/msgContent';
import type { TUploadItem } from '../src/app/state/room/roomInputDrafts';
import colorMXID from '../src/util/colorMXID';

type Search = ReturnType<typeof useAsyncSearch<string>>;
type SearchProps = {
  list: string[];
  scope?: string;
  /** Milliseconds each name takes to read: a list then takes many slices. */
  slow?: number;
  limit?: number;
};

/** What each render of the page with the search was given, oldest first. */
let renders: Search[] = [];
/** How many names the search has read. */
let read = 0;
let searchRoot: Root | undefined;
let searchProps: SearchProps = { list: [] };

// The getter and the options are the same objects from render to render, as
// every user of the search keeps them.
const quick = (name: string) => {
  read += 1;
  return name;
};
const slowly = (name: string) => {
  read += 1;
  const until = performance.now() + (searchProps.slow ?? 0);
  while (performance.now() < until);
  return name;
};
const optionsOf = new Map<number | undefined, { limit?: number; matchOptions: object }>();
const options = (limit?: number) => {
  if (!optionsOf.has(limit)) optionsOf.set(limit, { limit, matchOptions: { contain: true } });
  return optionsOf.get(limit)!;
};

function SearchPage({ list, scope, slow, limit }: SearchProps) {
  const search = useAsyncSearch(list, slow ? slowly : quick, options(limit), scope);
  renders.push(search);
  return null;
}

/**
 * A search over a few names answers within the call, unless its first slice
 * runs out: on a busy machine it could. The page's clock, which measures the
 * slice, stands still meanwhile, except for a search that is to take many.
 */
const inOneSlice = (work: () => void) => {
  if (searchProps.slow) {
    work();
    return;
  }
  const now = performance.now();
  performance.now = () => now;
  try {
    work();
  } finally {
    Reflect.deleteProperty(performance, 'now');
  }
};

const renderSearch = (next: SearchProps) => {
  searchProps = next;
  inOneSlice(() => flushSync(() => searchRoot?.render(<SearchPage {...next} />)));
};

const shown = ([result]: Search) => result && { query: result.query, items: result.items };
const latest = () => renders[renders.length - 1];

const searchApi = {
  mount(props: SearchProps) {
    flushSync(() => searchRoot?.unmount());
    renders = [];
    read = 0;
    searchRoot = createRoot(document.getElementById('root')!);
    renderSearch(props);
  },
  /** The same page with another list, scope or limit. */
  change(props: Partial<SearchProps>) {
    renderSearch({ ...searchProps, ...props });
  },
  /** Asks in one call, as an event handler does, and tells what then shows. */
  ask(query: string) {
    inOneSlice(() => flushSync(() => latest()[1](query)));
    return shown(latest());
  },
  reset() {
    flushSync(() => latest()[2]());
  },
  unmount() {
    flushSync(() => searchRoot?.unmount());
    searchRoot = undefined;
  },
  shown: () => shown(latest()),
  /** Forgets the renders so far, but the last. */
  forget() {
    renders = renders.slice(-1);
  },
  /** What each render showed. */
  history: () => renders.map(shown),
  read: () => read,
  /** How many different results, search handlers and reset handlers there were. */
  identities: () => ({
    results: new Set(renders.map(([result]) => result)).size,
    search: new Set(renders.map(([, search]) => search)).size,
    reset: new Set(renders.map(([, , reset]) => reset)).size,
  }),
};

const store = createStore();
let roomSets: Set<string>[] = [];
function RoomsPage({ label }: { label: number }) {
  const rooms = useAllJoinedRoomsSet();
  useLayoutEffect(() => {
    roomSets.push(rooms);
  });
  return <span>{label}</span>;
}

/** The set the page has at first, after a render of its own, and after each change. */
const roomsApi = () => {
  roomSets = [];
  const root = createRoot(document.getElementById('root')!);
  const render = (label: number) =>
    flushSync(() =>
      root.render(
        <Provider store={store}>
          <RoomsPage label={label} />
        </Provider>
      )
    );
  const steps: { rooms: string[]; same: boolean }[] = [];
  const note = () => {
    const last = roomSets[roomSets.length - 1];
    steps.push({ rooms: [...last], same: last === roomSets[0] });
  };
  flushSync(() => store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: ['!a', '!b'] }));
  render(1);
  note();
  render(2);
  note();
  flushSync(() => store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: ['!a', '!b', '!c'] }));
  note();
  flushSync(() => store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: ['!b', '!c'] }));
  note();
  root.unmount();
  return steps;
};

/** The colors the eight names are drawn in, in a theme. */
const nameColors = (theme: 'light' | 'dark') => {
  const root = document.documentElement;
  const className = theme === 'light' ? lightTheme : darkTheme;
  root.classList.add(...className.split(' '));
  const colors = new Map<string, string>();
  for (let i = 0; i < 200; i += 1) {
    const name = document.createElement('span');
    name.style.color = colorMXID(`@user${i}:example.org`);
    document.body.append(name);
    colors.set(name.style.color, getComputedStyle(name).color);
    name.remove();
  }
  const text = getComputedStyle(document.body).color;
  root.classList.remove(...className.split(' '));
  return { colors: Object.fromEntries(colors), text };
};

/**
 * A short video of 64 x 48 pixels, which the suite answers from its fixtures
 * (not every browser can record one): red all along, transparent, or sound
 * alone.
 */
const makeVideo = async (of: 'red' | 'nothing' | 'sound' = 'red'): Promise<Blob> =>
  (await fetch(`/made-videos/${of}.webm`)).blob();

const api = {
  videoStill,
  dom,
  keyboard,
  checkIndexedDBSupport,
  search: searchApi,
  rooms: roomsApi,
  nameColors,
  makeVideo,
  /** A video as it is prepared to be sent. */
  prepareVideo: (file: Blob) =>
    prepareAttachment({
      file,
      originalFile: file,
      metadata: { markedAsSpoiler: false },
    } as TUploadItem),
  /** Puts the suite's own page content in place of the last. */
  stage(html: string) {
    document.getElementById('stage')!.innerHTML = html;
  },
};

declare global {
  interface Window {
    sharedHelperTests: typeof api;
  }
}
window.sharedHelperTests = api;
