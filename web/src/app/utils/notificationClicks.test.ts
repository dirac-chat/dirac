import assert from 'node:assert/strict';
import { test } from 'node:test';

type Click = { id: number };

const settled = () =>
  new Promise((resolve) => {
    setTimeout(resolve, 30);
  });

/** The app: it keeps a click until a page says that it opened it. */
const app = () => {
  let kept: Click | null = null;
  let last = 0;
  let hears: ((click: Click) => void) | undefined;
  return {
    click: () => {
      last += 1;
      kept = { id: last };
      hears?.(kept);
    },
    kept: () => kept?.id,
    events: (act: Set<() => void>, settleMs: number) => ({
      listen: async (onClick: (click: Click) => void) => {
        hears = onClick;
        return () => {
          hears = undefined;
        };
      },
      waiting: async () => kept,
      opened: (id: number) => {
        if (kept?.id === id) kept = null;
      },
      onAct: (tell: () => void) => {
        act.add(tell);
        return () => act.delete(tell);
      },
      settleMs,
    }),
  };
};

let pages = 0;
/** A page newly loaded: the module and what it remembers are its own. */
const page = async (shell: ReturnType<typeof app>, settleMs = 5) => {
  pages += 1;
  const { followClicks } = (await import(
    `./notificationClicks.ts?page=${pages}`
  )) as typeof import('./notificationClicks');
  const acts = new Set<() => void>();
  const opens: number[] = [];
  const follow = () =>
    followClicks(
      shell.events(acts, settleMs),
      async ({ id }) => {
        opens.push(id);
      },
      (error) => assert.fail(String(error))
    );
  const stop = follow();
  await settled();
  return { opens, follow, stop, act: () => acts.forEach((tell) => tell()) };
};

test('a click opens once, and no later page opens it again', async () => {
  const shell = app();
  const first = await page(shell);
  shell.click();
  await settled();
  assert.deepEqual(first.opens, [1]);
  assert.equal(shell.kept(), undefined);
  assert.deepEqual((await page(shell)).opens, []);
});

test('a click before any page listens opens once it does', async () => {
  const shell = app();
  shell.click();
  shell.click();
  assert.deepEqual((await page(shell)).opens, [2], 'the later one alone');
});

test('a page that goes right after a click leaves it to the next', async () => {
  const shell = app();
  const leaving = await page(shell, 60_000);
  shell.click();
  await settled();
  assert.deepEqual(leaving.opens, [1]);
  assert.equal(shell.kept(), 1);
  assert.deepEqual((await page(shell)).opens, [1]);
  assert.equal(shell.kept(), undefined);
  leaving.act();
});

test('a user who went on from a click is not taken back to it', async () => {
  const shell = app();
  const first = await page(shell, 60_000);
  shell.click();
  await settled();
  first.act();
  assert.equal(shell.kept(), undefined);
  assert.deepEqual((await page(shell)).opens, []);
});

test('a page that follows anew does not open a click again', async () => {
  const shell = app();
  const first = await page(shell, 60_000);
  shell.click();
  await settled();
  first.stop();
  first.follow();
  await settled();
  assert.deepEqual(first.opens, [1]);
  // One that came while nobody followed is opened, and only that one is
  // told of.
  first.stop();
  shell.click();
  first.follow();
  await settled();
  assert.deepEqual(first.opens, [1, 2]);
  assert.equal(shell.kept(), 2);
  first.act();
  assert.equal(shell.kept(), undefined);
});
