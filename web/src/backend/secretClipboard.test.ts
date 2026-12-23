import { TestContext, test } from 'node:test';
import assert from 'node:assert/strict';
import { copySecret } from './secretClipboard';

const SECRET = 'EsTa aBcD';

/** A page in an app (`answer`: what its commands do) or in a browser, and what each copied. */
const page = (t: TestContext, userAgent: string, answer?: () => Promise<unknown>) => {
  const asked: unknown[] = [];
  const written: string[] = [];
  const set = (name: string, value: unknown) => {
    const before = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    t.after(() => {
      if (before) Object.defineProperty(globalThis, name, before);
      else Reflect.deleteProperty(globalThis, name);
    });
  };
  set('navigator', {
    userAgent,
    maxTouchPoints: 0,
    clipboard: { writeText: async (text: string) => written.push(text) },
  });
  set('window', {
    navigator: globalThis.navigator,
    location: { pathname: '/', href: 'http://localhost/' },
    ...(answer && {
      __TAURI_INTERNALS__: {
        invoke: (command: string, args: unknown) => {
          asked.push([command, args]);
          return answer();
        },
      },
    }),
  });
  if (answer) set('isTauri', true);
  return { asked, written };
};

const LINUX = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko)';
const ANDROID = 'Mozilla/5.0 (Linux; Android 15; Phone) AppleWebKit/537.36 Mobile Safari/537.36';
const command = ['plugin:dirac-host-tauri|copy_secret', { text: SECRET }];

[
  ['desktop', LINUX],
  ['Android', ANDROID],
].forEach(([app, userAgent]) =>
  test(`the ${app} app copies a secret itself`, async (t) => {
    const { asked, written } = page(t, userAgent, async () => null);
    assert.equal(await copySecret(SECRET), true);
    assert.deepEqual(asked, [command]);
    assert.deepEqual(written, []);
  })
);

test('a secret the app could not copy is copied by the page', async (t) => {
  const { asked, written } = page(t, LINUX, () => Promise.reject(new Error('no clipboard')));
  assert.equal(await copySecret(SECRET), true);
  assert.deepEqual(asked, [command]);
  assert.deepEqual(written, [SECRET]);
});

test('a browser copies a secret as any text', async (t) => {
  const { written } = page(t, LINUX);
  assert.equal(await copySecret(SECRET), true);
  assert.deepEqual(written, [SECRET]);
});
