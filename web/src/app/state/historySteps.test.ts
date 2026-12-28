import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHashRouter } from 'react-router-dom';
import { atShownEntry, changeAddressBetweenSteps } from './historySteps';

type Entry = { state: unknown; hash: string };

/**
 * A window whose browser takes its steps through the history only when told to
 * (`arrive`), one after the other, as WebKit takes its time over each.
 */
const slowWindow = () => {
  const entries: Entry[] = [{ state: null, hash: '#/attic/' }];
  let at = 0;
  const steps: number[] = [];
  const page = new EventTarget();
  const write = (state: unknown, href?: string) => ({
    state: structuredClone(state),
    hash: href === undefined ? entries[at].hash : href.slice(href.indexOf('#')),
  });
  const location = {
    origin: 'https://app.example',
    pathname: '/',
    search: '',
    get hash() {
      return entries[at].hash;
    },
    get href() {
      return `https://app.example/${entries[at].hash}`;
    },
  };
  const history = {
    get state() {
      return entries[at].state;
    },
    pushState(state: unknown, _: string, href?: string) {
      const entry = write(state, href);
      entries.splice(at + 1, entries.length, entry);
      at += 1;
    },
    replaceState(state: unknown, _: string, href?: string) {
      entries[at] = write(state, href);
    },
    go(delta: number) {
      steps.push(delta);
    },
  };
  return Object.assign(page, {
    location,
    history,
    document: { querySelector: () => null, defaultView: undefined as unknown },
    setTimeout,
    clearTimeout,
    steps,
    /** The browser arrives where its next step leads. */
    arrive: async () => {
      const delta = steps.shift();
      assert.ok(delta !== undefined, 'the browser was asked for no step');
      at += delta;
      page.dispatchEvent(new Event('popstate'));
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });
    },
    kept: () => entries.map(({ hash }) => hash),
    place: () => at,
  });
};

/** The attic, and on top of it the mill at a message, which Back is held at when `holds` says so. */
const routerAtMill = async (t: TestContext, holds = true) => {
  const view = slowWindow();
  view.document.defaultView = view;
  Object.defineProperty(globalThis, 'window', { configurable: true, value: view });
  t.after(() => Reflect.deleteProperty(globalThis, 'window'));
  let load: (() => void) | undefined;
  const attic = {
    path: '/attic/',
    loader: () =>
      holds
        ? null
        : new Promise((resolve) => {
            load = () => resolve(null);
          }),
  };
  const router = createHashRouter(
    [attic, ...['/mill/', '/mill/flour/', '/barn/'].map((path) => ({ path }))],
    { window: view as unknown as Window, hydrationData: { loaderData: { 0: null } } }
  );
  t.after(() => router.dispose());
  const go = changeAddressBetweenSteps(
    router,
    router.navigate as unknown as (...args: unknown[]) => Promise<void>
  );
  await go('/mill/flour/');
  router.getBlocker('accounts', ({ historyAction }) => holds && historyAction === 'POP');
  assert.deepEqual(view.kept(), ['#/attic/', '#/mill/flour/']);
  return {
    view,
    router,
    go,
    back: async () => {
      view.history.go(-1);
      await view.arrive();
    },
    blocker: () => router.state.blockers.get('accounts'),
    loaded: async () => {
      load?.();
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });
    },
  };
};

test('an address in the place of a page is written at once while nothing moves', async (t) => {
  const { view, router, go } = await routerAtMill(t);
  go('/mill/', { replace: true });
  assert.equal(router.state.location.pathname, '/mill/');
  assert.deepEqual(view.kept(), ['#/attic/', '#/mill/']);
});

test('a page that puts its address right on the way back leaves the entry before it alone', async (t) => {
  const { view, router, go, back, blocker } = await routerAtMill(t);
  await back();
  assert.equal(view.place(), 0);
  assert.equal(atShownEntry(), false);
  const corrected = go('/mill/', { replace: true });
  assert.deepEqual(view.kept(), ['#/attic/', '#/mill/flour/']);
  // The account is on hand before the browser is back where it was.
  blocker()?.proceed?.();
  await view.arrive();
  assert.equal(blocker()?.state, 'proceeding');
  await view.arrive();
  await corrected;
  assert.equal(router.state.location.pathname, '/attic/');
  assert.deepEqual(view.kept(), ['#/attic/', '#/mill/flour/']);
  assert.equal(atShownEntry(), true);
});

test('a page that Back does not leave after all has its address put right then', async (t) => {
  const { view, router, go, back, blocker } = await routerAtMill(t);
  await back();
  const corrected = go('/mill/', { replace: true });
  await view.arrive();
  // The account is not on hand yet: Back still goes on.
  assert.equal(router.state.location.pathname, '/mill/flour/');
  blocker()?.reset?.();
  await corrected;
  assert.equal(router.state.location.pathname, '/mill/');
  assert.deepEqual(view.kept(), ['#/attic/', '#/mill/']);
});

test('a new address on the way back goes on top of the page that shows', async (t) => {
  const { view, router, go, back } = await routerAtMill(t);
  await back();
  const opened = go('/barn/');
  assert.deepEqual(view.kept(), ['#/attic/', '#/mill/flour/']);
  await view.arrive();
  await opened;
  assert.equal(router.state.location.pathname, '/barn/');
  assert.deepEqual(view.kept(), ['#/attic/', '#/mill/flour/', '#/barn/']);
});

test('a new address waits for a step back that is allowed, and goes on top of where it led', async (t) => {
  const { view, router, go, back, blocker } = await routerAtMill(t);
  await back();
  blocker()?.proceed?.();
  const opened = go('/barn/');
  await view.arrive();
  await view.arrive();
  await opened;
  assert.equal(router.state.location.pathname, '/barn/');
  assert.deepEqual(view.kept(), ['#/attic/', '#/barn/']);
});

test('a page that is left puts nothing right while the one before it loads', async (t) => {
  const { view, router, go, back, loaded } = await routerAtMill(t, false);
  await back();
  assert.equal(router.state.location.pathname, '/mill/flour/');
  const corrected = go('/mill/', { replace: true });
  await loaded();
  await corrected;
  assert.equal(router.state.location.pathname, '/attic/');
  assert.deepEqual(view.kept(), ['#/attic/', '#/mill/flour/']);
});
