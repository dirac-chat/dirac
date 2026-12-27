import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const script = html.match(/<script id="start-again">([\s\S]*?)<\/script>/)?.[1];
assert.ok(script);

/** A page anew, in a browser whose session storage is `kept`, or that keeps nothing. */
const load = (kept?: Map<string, string>) => {
  const reloads: number[] = [];
  const paused: (() => void)[] = [];
  let reloaded = 0;
  type Listener = (event: { target: unknown }) => void;
  const listeners = new Map<string, Listener>();
  const page: {
    diracStart?: { again: () => boolean; loaded: () => void };
    [name: string]: unknown;
  } = {
    get sessionStorage() {
      if (!kept) throw new Error('The operation is insecure.');
      return {
        getItem: (key: string) => kept.get(key) ?? null,
        setItem: (key: string, value: string) => kept.set(key, value),
        removeItem: (key: string) => kept.delete(key),
      };
    },
    location: {
      reload: () => {
        reloaded += 1;
      },
    },
    addEventListener: (type: string, listener: Listener, capture?: boolean) => {
      // What does not load is told to its element alone, on the way down.
      assert.equal(capture, type === 'error' ? true : undefined);
      listeners.set(type, listener);
    },
    removeEventListener: (type: string, listener: Listener) => {
      if (listeners.get(type) === listener) listeners.delete(type);
    },
  };
  runInNewContext(script, {
    window: page,
    setTimeout: (run: () => void, pause: number) => {
      reloads.push(pause);
      paused.push(run);
    },
  });
  assert.ok(page.diracStart);
  return {
    ...page.diracStart,
    lose: (tagName?: string) => listeners.get('error')?.({ target: { tagName } }),
    leave: () => listeners.get('beforeunload')?.({ target: undefined }),
    waitOut: () => {
      paused.forEach((run) => run());
      return reloaded;
    },
    reloads,
  };
};

test('the script comes before the first module', () => {
  const [before] = html.split('<script type="module"');
  assert.ok(before.includes('<script id="start-again">'));
});

test('a page whose app does not load loads again some times, with pauses', () => {
  const kept = new Map<string, string>();
  const pauses = Array.from({ length: 5 }, (_, times) => {
    const page = load(kept);
    // Its first module or one after it: they are counted together.
    if (times % 2) assert.equal(page.again(), true);
    else page.lose('SCRIPT');
    return page.reloads;
  });
  assert.deepEqual(pauses, [[0], [1_000], [3_000], [10_000], [30_000]]);

  const last = load(kept);
  assert.equal(last.again(), false);
  assert.deepEqual(last.reloads, []);

  // The user loads it again: as many tries as before.
  const own = load(kept);
  assert.equal(own.again(), true);
  assert.deepEqual(own.reloads, [0]);
});

test('a page whose app loaded is not loaded again for another script, and counts anew', () => {
  const kept = new Map<string, string>();
  load(kept).again();
  const page = load(kept);
  page.loaded();
  page.lose('SCRIPT');
  assert.deepEqual(page.reloads, []);
  load(kept).again();
  assert.equal(kept.get('dirac_boot_reloaded'), '1');
});

test('a user who leaves while the page loads is not pulled back', () => {
  const kept = new Map<string, string>();
  const page = load(kept);
  page.leave();
  // The browser ends what the page still loads.
  page.lose('SCRIPT');
  assert.equal(page.again(), true);
  assert.deepEqual([page.reloads, kept.size], [[], 0]);

  const pausing = load(kept);
  pausing.lose('SCRIPT');
  pausing.leave();
  assert.equal(pausing.waitOut(), 0);

  const staying = load(kept);
  staying.lose('SCRIPT');
  assert.equal(staying.waitOut(), 1);
});

test('a picture that did not load is no reason', () => {
  const page = load(new Map());
  page.lose('IMG');
  page.lose();
  assert.deepEqual(page.reloads, []);
});

test('a page whose browser keeps nothing for it is not loaded again', () => {
  const page = load();
  assert.equal(page.again(), false);
  page.lose('SCRIPT');
  page.loaded();
  assert.deepEqual(page.reloads, []);
});
