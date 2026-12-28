import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import {
  type ClientConfigState,
  PAUSES_MS,
  configWithoutFile,
  followConfigFile,
} from './clientConfigFile';

type Answer = Response | Error | 'none';
const file = (text: string, status = 200) => new Response(text, { status });
const GOOD = '{"displayName":"Harbor"}';

/** A page that asks for the file, with its clock standing. */
const start = (t: TestContext, first: Answer, hidden = false) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const page = Object.assign(new EventTarget(), { hidden });
  const network = new EventTarget();
  const asked: RequestInit[] = [];
  const heard: ClientConfigState[] = [];
  const serves = { answer: first };
  t.mock.method(globalThis, 'fetch', (_url: string, options: RequestInit) => {
    asked.push(options);
    const { answer } = serves;
    return new Promise<Response>((resolve, reject) => {
      options.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      if (answer instanceof Error) reject(answer);
      else if (answer !== 'none') resolve(answer.clone());
    });
  });
  const globals = globalThis as unknown as Record<string, unknown>;
  const before = { window: globals.window, document: globals.document };
  Object.assign(globals, { window: network, document: page });
  const following = followConfigFile('/config.json', (state) => heard.push(state));
  t.after(() => {
    following.stop();
    Object.assign(globals, before);
  });
  const settle = () =>
    new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  return {
    ...following,
    asked,
    heard,
    serves,
    settle,
    last: () => heard[heard.length - 1],
    async passes(ms: number) {
      t.mock.timers.tick(ms);
      await settle();
    },
    async online() {
      network.dispatchEvent(new Event('online'));
      await settle();
    },
    async shows(visible: boolean) {
      page.hidden = !visible;
      page.dispatchEvent(new Event('visibilitychange'));
      await settle();
    },
  };
};

test('a file that comes is asked for once', async (t) => {
  const page = start(t, file(GOOD));
  await page.settle();
  assert.deepEqual(page.heard, [{ status: 'ready', config: { displayName: 'Harbor' } }]);
  assert.equal(page.asked[0].cache, undefined);
  await page.online();
  await page.shows(false);
  await page.shows(true);
  await page.passes(600_000);
  assert.equal(page.asked.length, 1);
});

test('a slow answer is waited for, whatever the network says meanwhile', async (t) => {
  const page = start(t, 'none');
  await page.passes(600_000);
  await page.online();
  await page.shows(false);
  await page.shows(true);
  assert.equal(page.asked.length, 1);
  assert.deepEqual(page.heard, []);
});

Object.entries({
  'an error in JSON': [file('{"error":"busy"}', 503), '503'],
  'a missing file': [file('<!doctype html>', 404), '404'],
  null: [file('null'), ''],
  'a list': [file('[]'), ''],
  'a text': [file('"file"'), ''],
}).forEach(([what, [answer, message]]) =>
  test(`${what} is not the configuration`, async (t) => {
    const page = start(t, answer as Response);
    await page.settle();
    const state = page.last();
    assert.ok(state.status === 'failed' && state.error instanceof Error);
    assert.equal(state.error.message, message);
  })
);

test('a page in its place is not the configuration', async (t) => {
  const page = start(t, file('<!doctype html><title>Dirac</title>'));
  await page.settle();
  assert.equal(page.last().status, 'failed');
});

test('it asks again with growing pauses, never shows less, and goes on by itself', async (t) => {
  const page = start(t, new TypeError('Failed to fetch'));
  await page.settle();
  let asked = 1;
  // eslint-disable-next-line no-restricted-syntax
  for (const pause of [...PAUSES_MS, 30_000, 30_000]) {
    if (pause) {
      // eslint-disable-next-line no-await-in-loop
      await page.passes(pause - 1);
      assert.equal(page.asked.length, asked, `asked before ${pause} ms`);
    }
    // eslint-disable-next-line no-await-in-loop
    await page.passes(pause ? 1 : 0);
    asked += 1;
    assert.equal(page.asked.length, asked, `not asked after ${pause} ms`);
  }
  assert.ok(page.heard.every(({ status }) => status === 'failed'));
  assert.equal(page.asked[1].cache, 'no-cache');
  page.serves.answer = file(GOOD);
  await page.passes(30_000);
  assert.equal(page.last().status, 'ready');
  await page.passes(600_000);
  assert.equal(page.asked.length, asked + 1);
});

test('it asks at once when the network is back, also past a request that hangs', async (t) => {
  const page = start(t, new TypeError('Failed to fetch'));
  await page.settle();
  page.serves.answer = 'none';
  await page.passes(0);
  assert.equal(page.asked.length, 2);
  page.serves.answer = file(GOOD);
  await page.online();
  assert.equal(page.asked.length, 3);
  assert.equal(page.asked[1].signal?.aborted, true);
  assert.equal(page.last().status, 'ready');
});

test('a page hidden for long makes no requests until it is seen', async (t) => {
  const page = start(t, new TypeError('Failed to fetch'), true);
  await page.settle();
  // eslint-disable-next-line no-restricted-syntax
  for (const pause of PAUSES_MS) {
    // eslint-disable-next-line no-await-in-loop
    await page.passes(pause);
  }
  const asked = 1 + PAUSES_MS.length;
  assert.equal(page.asked.length, asked);
  await page.passes(600_000);
  await page.online();
  await page.passes(600_000);
  assert.equal(page.asked.length, asked);
  page.serves.answer = file(GOOD);
  await page.shows(true);
  assert.equal(page.asked.length, asked + 1);
  assert.equal(page.last().status, 'ready');
});

test('asked again by its user it loads, then fails or not', async (t) => {
  const page = start(t, new TypeError('Failed to fetch'));
  await page.settle();
  page.retry();
  assert.equal(page.last().status, 'loading');
  await page.settle();
  assert.equal(page.last().status, 'failed');
  page.serves.answer = file(GOOD);
  page.retry();
  await page.settle();
  assert.equal(page.last().status, 'ready');
});

test('once stopped it neither asks nor says anything', async (t) => {
  const page = start(t, new TypeError('Failed to fetch'));
  await page.settle();
  page.serves.answer = 'none';
  await page.passes(0);
  page.stop();
  const said = page.heard.length;
  await page.online();
  await page.shows(true);
  await page.passes(600_000);
  assert.equal(page.asked.length, 2);
  assert.equal(page.heard.length, said);
});

test('without the file the addresses keep their kind', () => {
  const uses = (address: string, base = '/') => {
    const { hash, pathname } = new URL(address, 'https://app.example');
    return configWithoutFile({ hash, pathname }, base).hashRouter?.enabled ? '#' : 'path';
  };
  assert.equal(uses('/#/home/!harbor:example.org'), '#');
  assert.equal(uses('/?loginToken=abc#/login/example.org'), '#');
  assert.equal(uses('/home/old#/home/new'), '#');
  assert.equal(uses('/home/!harbor:example.org'), 'path');
  assert.equal(uses('/login/example.org/?loginToken=abc'), 'path');
  ['/', '/?loginToken=abc', '/#', '/index.html'].forEach((none) => assert.equal(uses(none), '#'));
  assert.equal(uses('/chat/', '/chat/'), '#');
  assert.equal(uses('/chat', '/chat/'), '#');
  assert.equal(uses('/chat/home', '/chat/'), 'path');
});
