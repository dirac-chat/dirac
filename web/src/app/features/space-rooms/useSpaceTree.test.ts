import assert from 'node:assert/strict';
import test from 'node:test';
import { StrictMode, act, createElement, useState } from 'react';
import type {
  AccountProvider as Provider,
  BackendProvider as Backend,
} from '../../../backend/hooks';
import { BackendClient, BackendError } from '../../../backend/client';
import type { RoomSummary, SpaceChild, SpaceNode } from '../../../backend/protocol.gen';
import { Replica } from '../../../backend/replica';
import type { SpaceTree } from './spaceTree';

/*
 * The hook in the real React, on a document that has just what React asks
 * for to render components that draw nothing.
 */
const element = (nodeName: string) => ({
  nodeType: 1,
  nodeName,
  tagName: nodeName,
  namespaceURI: 'http://www.w3.org/1999/xhtml',
  textContent: '',
  addEventListener: () => undefined,
  removeEventListener: () => undefined,
});
const page = { ...element('#document'), nodeType: 9, activeElement: null, defaultView: globalThis };
const stored = new Map<string, string>();
Object.assign(globalThis, {
  window: globalThis,
  document: page,
  HTMLIFrameElement: class {},
  IS_REACT_ACT_ENVIRONMENT: true,
});
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  },
});

// They look for the window as they load.
const load = async () => {
  const { createRoot } = await import('react-dom/client');
  const { AccountProvider, BackendProvider } = await import('../../../backend/hooks');
  const { useSpaceTree } = await import('./useSpaceTree');
  const { forgetListings } = await import('./spaceListings');
  return { createRoot, AccountProvider, BackendProvider, useSpaceTree, forgetListings };
};

const id = (name: string) => `!${name}:harbor.example`;
const short = (roomId: string) => roomId.slice(1).split(':')[0];
const child = (name: string, more: Partial<SpaceChild> = {}): SpaceChild => ({
  roomId: id(name),
  via: ['harbor.example'],
  suggested: false,
  ts: 1,
  ...more,
});
const space = (name: string, ...children: SpaceChild[]): SpaceNode => ({
  roomId: id(name),
  children,
});
const joinedRoom = (name: string) =>
  ({ roomId: id(name), name, membership: 'joined' } as RoomSummary);
const entry = (name: string, more = {}) => ({ room_id: id(name), name, ...more });

type Asked = {
  account: string;
  space: string;
  from?: string;
  answer: (value: unknown) => Promise<void>;
  fail: (error: unknown) => Promise<void>;
};
type Sink = {
  snapshot: (data: unknown, partial: boolean) => void;
  diff: (ops: unknown[]) => void;
};

let accounts = 0;
/** An account of its own for each test: what is kept is kept per sign-in. */
const newAccount = () => {
  accounts += 1;
  return `@user${accounts}:harbor.example`;
};

/** A backend with the spaces and rooms of some accounts; its requests wait for the test. */
const world = (data: Record<string, { spaces: SpaceNode[]; rooms?: RoomSummary[] }>) => {
  const asked: Asked[] = [];
  const sinks = new Map<string, Sink>();
  const client = {
    subscribe: (stream: 'spaces' | 'rooms', _: unknown, account: string, sink: Sink) => {
      sinks.set(`${stream} ${account}`, sink);
      sink.snapshot(data[account][stream] ?? [], false);
      return () => sinks.delete(`${stream} ${account}`);
    },
    request: (method: string, params: { path: string; query: [string, string][] }, of: string) => {
      assert.equal(method, 'raw.request');
      return new Promise((resolve, reject) => {
        asked.push({
          account: of,
          space: short(decodeURIComponent(params.path.split('/')[5])),
          from: Object.fromEntries(params.query).from,
          answer: (value) => act(async () => resolve(value)),
          fail: (error) => act(async () => reject(error)),
        });
      });
    },
    check: () => undefined,
    isFrozen: () => false,
  } as unknown as BackendClient;
  const replica = new Replica(client, { schedule: (run) => queueMicrotask(run), linger: 0 });
  return {
    asked,
    replica,
    change: (stream: 'spaces' | 'rooms', account: string, value: SpaceNode | RoomSummary) =>
      act(async () => sinks.get(`${stream} ${account}`)?.diff([{ op: 'upsert', value }])),
  };
};

type Shown = { account: string; spaceId?: string };

/** Mounts pages; `seen` has the tree of every render, by page. */
const mount = async (
  { replica }: Pick<ReturnType<typeof world>, 'replica'>,
  first: Shown[],
  { strict = false } = {}
) => {
  const { createRoot, AccountProvider, BackendProvider, useSpaceTree } = await load();
  const seen: SpaceTree[][] = first.map(() => []);
  let show: (pages: Shown[]) => void = () => undefined;
  function Page({ at, spaceId }: { at: number; spaceId: string }) {
    seen[at].push(useSpaceTree(spaceId));
    return null;
  }
  function App() {
    const [pages, setPages] = useState(first);
    show = setPages;
    return createElement(
      BackendProvider,
      { replica } as Parameters<typeof Backend>[0],
      pages.map(({ account, spaceId = id('top') }, at) =>
        createElement(
          AccountProvider,
          // eslint-disable-next-line react/no-array-index-key
          { key: at, account, signIn: `sign-in of ${account}` } as unknown as Parameters<
            typeof Provider
          >[0],
          createElement(Page, { at, spaceId })
        )
      )
    );
  }
  const root = createRoot({
    ...element('DIV'),
    ownerDocument: page,
  } as unknown as Element);
  const app = createElement(App);
  await act(async () => root.render(strict ? createElement(StrictMode, null, app) : app));
  return {
    seen,
    last: (at = 0) => seen[at][seen[at].length - 1],
    show: (pages: Shown[]) => act(async () => show(pages)),
    unmount: () => act(async () => root.unmount()),
  };
};

const listing = (tree: SpaceTree, name = 'top') => {
  const found = tree.listings.get(id(name));
  assert.ok(found, `no listing of ${name}`);
  return found;
};
const names = (tree: SpaceTree, name?: string) => [...listing(tree, name).rooms.keys()].map(short);
const drawn = (tree: SpaceTree) =>
  tree.groups.map(
    ({ spaceId, rooms }) =>
      `${short(spaceId)}: ${rooms?.map(({ roomId }) => short(roomId)).join(' ') ?? '?'}`
  );
const offline = () => new BackendError({ code: 'network', message: 'no connection' });
const refused = () =>
  new BackendError({
    code: 'matrix',
    message: 'not allowed',
    matrix: { errcode: 'M_FORBIDDEN', status: 403 },
  });

test('two pages with the same space ask once and show the same', async () => {
  const account = newAccount();
  const it = world({ [account]: { spaces: [space('top', child('hall'))] } });
  const pages = await mount(it, [{ account }, { account }]);
  assert.deepEqual(
    it.asked.map((one) => one.space),
    ['top']
  );
  assert.equal(listing(pages.last()).loading, true);
  await it.asked[0].answer({ rooms: [entry('top'), entry('hall')] });
  assert.deepEqual([names(pages.last(0)), names(pages.last(1))], [['hall'], ['hall']]);
  assert.equal(listing(pages.last(0)), listing(pages.last(1)));
  assert.deepEqual([listing(pages.last()).complete, listing(pages.last()).loading], [true, false]);
  assert.equal(it.asked.length, 1);
  await pages.unmount();
});

test('a page mounted twice by the strict mode asks once', async () => {
  const account = newAccount();
  const it = world({ [account]: { spaces: [space('top', child('hall'))] } });
  const pages = await mount(it, [{ account }], { strict: true });
  assert.equal(it.asked.length, 1);
  await it.asked[0].answer({ rooms: [entry('hall')] });
  assert.deepEqual(names(pages.last()), ['hall']);
  assert.equal(it.asked.length, 1);
  await pages.unmount();
});

test('a page opened again shows the last answer, and asks again only after five minutes', async (t) => {
  const account = newAccount();
  const it = world({ [account]: { spaces: [space('top', child('hall'))] } });
  const pages = await mount(it, [{ account }]);
  await it.asked[0].answer({ rooms: [entry('hall')] });
  const kept = listing(pages.last());
  await pages.unmount();

  const again = await mount(it, [{ account }]);
  // The stream's own first answer comes a moment later here: the app holds it open.
  assert.equal(listing(again.seen[0].find((tree) => tree.listings.size > 0) as SpaceTree), kept);
  assert.equal(it.asked.length, 1);
  await again.unmount();

  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 6 * 60_000);
  const late = await mount(it, [{ account }]);
  assert.equal(it.asked.length, 2);
  assert.equal(listing(late.last()), kept, 'shown while it is asked for again');
  const renders = late.seen[0].length;
  await it.asked[1].answer({ rooms: [entry('hall')] });
  assert.equal(late.seen[0].length, renders, 'the same answer renders nothing');
  await late.unmount();
});

test('the first render has the kept answer while the streams are held open', async () => {
  const account = newAccount();
  const it = world({ [account]: { spaces: [space('top', child('hall'))] } });
  const pages = await mount(it, [{ account }, { account, spaceId: id('other') }]);
  await it.asked[0].answer({ rooms: [entry('hall')] });
  await pages.show([
    { account, spaceId: id('other') },
    { account, spaceId: id('other') },
  ]);
  const before = pages.seen[0].length;
  await pages.show([{ account }, { account, spaceId: id('other') }]);
  const first = pages.seen[0][before];
  assert.deepEqual(drawn(first), ['top: hall']);
  assert.deepEqual(names(first), ['hall']);
  assert.equal(it.asked.length, 1);
  await pages.unmount();
});

test('another account sees nothing of the one before, and each asks for itself', async () => {
  const [one, two] = [newAccount(), newAccount()];
  const it = world({
    [one]: { spaces: [space('top', child('hall'))] },
    [two]: { spaces: [space('top', child('hall'), child('attic'))] },
  });
  const pages = await mount(it, [{ account: one }]);
  await it.asked[0].answer({ rooms: [entry('hall', { room_type: 'm.space' })] });
  assert.deepEqual(drawn(pages.last()), ['top: ', 'hall: ?']);
  const before = pages.seen[0].length;
  await pages.show([{ account: two }]);
  pages.seen[0].slice(before).forEach((tree) => {
    tree.listings.forEach(({ rooms }) => assert.equal(rooms.size, 0));
    assert.ok(!drawn(tree).includes('hall: ?'));
  });
  assert.deepEqual(
    it.asked.map(({ account }) => account),
    [one, two]
  );
  await it.asked[1].answer({ rooms: [entry('attic')] });
  assert.deepEqual(names(pages.last()), ['attic']);
  await pages.show([{ account: one }]);
  assert.deepEqual(names(pages.last()), ['hall']);
  assert.equal(it.asked.length, 2);
  await pages.unmount();
});

test('a page closed while a request runs asks for no more; opened again it goes on with that request', async () => {
  const account = newAccount();
  const it = world({ [account]: { spaces: [space('top', child('hall'), child('attic'))] } });
  const first = await mount(it, [{ account }]);
  await first.unmount();
  const second = await mount(it, [{ account }]);
  assert.equal(it.asked.length, 1, 'the request under way is not made twice');
  await second.unmount();
  const renders = second.seen[0].length;
  await it.asked[0].answer({ rooms: [entry('hall')], next_batch: 'two' });
  assert.equal(it.asked.length, 1, 'no further page is asked for');
  assert.equal(second.seen[0].length, renders);

  const third = await mount(it, [{ account }]);
  assert.deepEqual(names(third.last()), ['hall']);
  assert.equal(listing(third.last()).complete, false);
  await it.asked[1].answer({ rooms: [entry('hall')], next_batch: 'two' });
  assert.equal(it.asked[2].from, 'two');
  await it.asked[2].answer({ rooms: [entry('attic')] });
  assert.deepEqual(names(third.last()), ['hall', 'attic']);
  await third.unmount();
});

test('a page closed while a try waits asks no more', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const account = newAccount();
  const it = world({ [account]: { spaces: [space('top', child('hall'))] } });
  const pages = await mount(it, [{ account }]);
  await it.asked[0].fail(offline());
  await pages.unmount();
  await act(async () => t.mock.timers.tick(120_000));
  assert.equal(it.asked.length, 1);
});

test('a failure is told after the second try, beside what is shown, and retry asks at once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const account = newAccount();
  const it = world({ [account]: { spaces: [space('top', child('hall'), child('attic'))] } });
  const pages = await mount(it, [{ account }]);
  await it.asked[0].answer({ rooms: [entry('hall')], next_batch: 'two' });
  await it.asked[1].fail(offline());
  assert.equal(listing(pages.last()).problem, undefined);
  await act(async () => t.mock.timers.tick(1000));
  await it.asked[2].fail(offline());
  assert.match(String(listing(pages.last()).problem), /no connection/);
  assert.deepEqual(names(pages.last()), ['hall']);
  await act(async () => pages.last().retry());
  assert.equal(it.asked.length, 4);
  assert.equal(it.asked[3].from, 'two');
  assert.ok(listing(pages.last()).problem, 'told until an answer comes');
  await it.asked[3].answer({ rooms: [entry('attic')] });
  assert.equal(listing(pages.last()).problem, undefined);
  assert.deepEqual(names(pages.last()), ['hall', 'attic']);
  await pages.unmount();
});

test('a refusal is told and not asked again by itself, only by retry', async () => {
  const account = newAccount();
  const it = world({ [account]: { spaces: [space('top', child('hall'))] } });
  const pages = await mount(it, [{ account }]);
  await it.asked[0].fail(refused());
  assert.match(String(listing(pages.last()).problem), /not allowed/);
  assert.deepEqual([listing(pages.last()).loading, it.asked.length], [false, 1]);
  await it.change('rooms', account, joinedRoom('elsewhere'));
  assert.equal(it.asked.length, 1);
  await act(async () => pages.last().retry());
  await it.asked[1].answer({ rooms: [entry('hall')] });
  assert.deepEqual(names(pages.last()), ['hall']);
  await pages.unmount();
});

test('only a space that lists a new room the account is not in is asked again', async () => {
  const account = newAccount();
  const it = world({
    [account]: {
      spaces: [space('top', child('hall'), child('wing')), space('wing', child('nook'))],
      rooms: [joinedRoom('mine')],
    },
  });
  const pages = await mount(it, [{ account }]);
  assert.deepEqual(
    it.asked.map((one) => one.space),
    ['top', 'wing']
  );
  await it.asked[0].answer({ rooms: [entry('hall')] });
  await it.asked[1].answer({ rooms: [] });
  const hall = pages.last().groups[0];
  await it.change('spaces', account, space('wing', child('nook'), child('mine')));
  assert.equal(it.asked.length, 2, 'a joined room says all by itself');
  await it.change('spaces', account, space('wing', child('nook'), child('mine'), child('new')));
  assert.deepEqual(
    it.asked.map((one) => one.space),
    ['top', 'wing', 'wing']
  );
  assert.equal(pages.last().groups[0], hall);
  await it.asked[2].answer({ rooms: [entry('new')] });
  assert.deepEqual(names(pages.last(), 'wing'), ['new']);
  assert.equal(it.asked.length, 3);
  await pages.unmount();
});

const waiting = (tree: SpaceTree) => [...(listing(tree).pending ?? [])].map(short);

test('a room listed after the last answer is named as waited for until the answer comes', async () => {
  const account = newAccount();
  const it = world({
    [account]: {
      spaces: [space('top', child('hall'), child('hidden'), child('mine'))],
      rooms: [joinedRoom('mine')],
    },
  });
  const pages = await mount(it, [{ account }]);
  assert.deepEqual(waiting(pages.last()), ['hall', 'hidden']);
  await it.asked[0].answer({ rooms: [entry('hall')] });
  assert.equal(
    listing(pages.last()).pending,
    undefined,
    'one that cannot be seen is not waited for'
  );

  const before = pages.seen[0].length;
  const more = [child('hall'), child('hidden'), child('mine'), child('new'), child('secret')];
  await it.change('spaces', account, space('top', ...more));
  pages.seen[0].slice(before).forEach((tree) => {
    assert.ok(drawn(tree)[0].includes('new'));
    assert.deepEqual(waiting(tree), ['new', 'secret'], 'named in the render that lists it');
    assert.equal(listing(tree).complete, true);
  });
  assert.ok(pages.seen[0].length > before);
  const renders = pages.seen[0].length;
  await it.change('rooms', account, joinedRoom('elsewhere'));
  assert.equal(pages.seen[0].length, renders);
  await it.asked[1].answer({ rooms: [entry('hall'), entry('new')] });
  assert.equal(listing(pages.last()).pending, undefined);
  assert.deepEqual(names(pages.last()), ['hall', 'new']);
  await pages.unmount();
});

test('a room listed after the last answer is waited for until the second failure', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const account = newAccount();
  const it = world({ [account]: { spaces: [space('top', child('hall'))] } });
  const pages = await mount(it, [{ account }]);
  await it.asked[0].answer({ rooms: [entry('hall')] });
  await it.change('spaces', account, space('top', child('hall'), child('new')));
  await it.asked[1].fail(offline());
  assert.deepEqual(waiting(pages.last()), ['new']);
  await act(async () => t.mock.timers.tick(1000));
  assert.deepEqual(waiting(pages.last()), ['new']);
  await it.asked[2].fail(offline());
  assert.equal(listing(pages.last()).pending, undefined);
  assert.ok(listing(pages.last()).problem);
  assert.deepEqual(names(pages.last()), ['hall']);
  await pages.unmount();
});

test('a room joined while it is waited for, or left before any answer had it, is told at once', async () => {
  const account = newAccount();
  const it = world({ [account]: { spaces: [space('top', child('hall'))] } });
  const pages = await mount(it, [{ account }]);
  await it.asked[0].answer({ rooms: [entry('hall')] });
  await it.change('spaces', account, space('top', child('hall'), child('new')));
  assert.deepEqual(waiting(pages.last()), ['new']);
  await it.change('rooms', account, joinedRoom('new'));
  assert.equal(listing(pages.last()).pending, undefined);
  await it.change('rooms', account, { ...joinedRoom('new'), membership: 'left' });
  assert.deepEqual(waiting(pages.last()), ['new']);
  await pages.unmount();
});

test('a change that shows nothing does not render the page', async () => {
  const account = newAccount();
  const it = world({ [account]: { spaces: [space('top', child('hall')), space('other')] } });
  const pages = await mount(it, [{ account }]);
  await it.asked[0].answer({ rooms: [entry('hall')] });
  const renders = pages.seen[0].length;
  await it.change('spaces', account, space('other', child('far')));
  await it.change('spaces', account, space('top', child('hall')));
  await it.change('rooms', account, joinedRoom('elsewhere'));
  assert.equal(pages.seen[0].length, renders);
  await pages.unmount();
});

test('which rooms are spaces is kept on the device, corrected, and read whatever its shape', async () => {
  const [account, other] = [newAccount(), newAccount()];
  stored.set(`spaceRooms${account}`, JSON.stringify([id('attic'), id('far'), 7, null]));
  stored.set(`spaceRooms${other}`, '{"no": "list"');
  const spaces = [space('top', child('attic'), child('hall'))];
  const it = world({ [account]: { spaces }, [other]: { spaces } });
  const pages = await mount(it, [{ account }, { account: other }]);
  assert.deepEqual(drawn(pages.last(0)), ['top: hall', 'attic: ?']);
  assert.deepEqual(drawn(pages.last(1)), ['top: attic hall']);
  await it.asked[0].answer({ rooms: [entry('attic'), entry('hall', { room_type: 'm.space' })] });
  assert.deepEqual(drawn(pages.last(0)), ['top: attic', 'hall: ?']);
  assert.deepEqual(JSON.parse(stored.get(`spaceRooms${account}`) ?? ''), [id('far'), id('hall')]);
  await pages.unmount();
});

test('a space that lists nothing is not asked about', async () => {
  const account = newAccount();
  const it = world({ [account]: { spaces: [space('top')], rooms: [joinedRoom('mine')] } });
  const pages = await mount(it, [{ account }]);
  assert.deepEqual([listing(pages.last()).complete, listing(pages.last()).loading], [true, false]);
  await it.change('spaces', account, space('top', child('mine')));
  assert.equal(it.asked.length, 0);
  assert.equal(listing(pages.last()).loading, false);
  await pages.unmount();
});

test('many spaces are asked about a few at a time, and a rate limit holds all of them', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const account = newAccount();
  const wings = Array.from({ length: 9 }, (_, at) => `wing${at}`);
  const it = world({
    [account]: {
      spaces: [
        space('top', ...wings.map((name) => child(name))),
        ...wings.map((name) => space(name, child(`room-${name}`))),
      ],
    },
  });
  const pages = await mount(it, [{ account }]);
  assert.deepEqual(
    it.asked.map((one) => one.space),
    ['top', 'wing0', 'wing1', 'wing2']
  );
  await it.asked[0].fail(
    new BackendError({
      code: 'matrix',
      message: 'slow down',
      matrix: { errcode: 'M_LIMIT_EXCEEDED', status: 429, retryAfterMs: 5000 },
    })
  );
  await it.asked[1].answer({ rooms: [] });
  assert.equal(it.asked.length, 4);
  await act(async () => t.mock.timers.tick(5001));
  assert.equal(it.asked.length, 6);
  assert.equal(listing(pages.last()).problem, undefined);
  await pages.unmount();
});

test('nothing is kept of a sign-in that ended, nor written down by what it still asked', async () => {
  const account = newAccount();
  const it = world({ [account]: { spaces: [space('top', child('hall'))] } });
  const pages = await mount(it, [{ account }]);
  const { forgetListings } = await load();
  forgetListings(account, `sign-in of ${account}`);
  await it.asked[0].answer({ rooms: [entry('hall', { room_type: 'm.space' })] });
  assert.equal(stored.has(`spaceRooms${account}`), false);
  await pages.unmount();
  const again = await mount(it, [{ account }]);
  assert.equal(listing(again.last()).loading, true);
  await again.unmount();
});
