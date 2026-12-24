import assert from 'node:assert/strict';
import test from 'node:test';
import { browserShowsNotices, noticesLeft, showNotice } from './notices';

const TEXT = { title: 'Harbor', body: 'Tide', tag: 'one' };
const OPENS = { account: '@me:example.org', opens: 'invites' as const };

type Asked = { type: string };

/** A browser that takes notifications from its service worker alone. */
const browser = (t: test.TestContext, answers: boolean) => {
  const shown: { title: string }[] = [];
  const asked: Asked[] = [];
  const active = {
    postMessage: (message: Asked, [port]: MessagePort[]) => {
      asked.push(message);
      if (answers) port.postMessage(true);
    },
  };
  const registration = {
    active,
    showNotification: async (title: string, options: NotificationOptions) => {
      shown.push({ title, ...options });
    },
    getNotifications: async () => shown,
  };
  const played = {
    Notification: class {
      static permission = 'granted';

      constructor() {
        throw new TypeError('Illegal constructor');
      }
    },
    navigator: {
      userAgent: 'Mozilla/5.0 (Linux; Android 16) Chrome/150.0.0.0 Mobile Safari/537.36',
      serviceWorker: {
        ready: Promise.resolve(registration),
        getRegistration: async () => registration,
      },
    },
  };
  const before = Object.getOwnPropertyDescriptors(globalThis);
  Object.entries({ ...played, window: { ...played } }).forEach(([name, value]) =>
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
  );
  t.after(() => {
    (['Notification', 'navigator', 'window'] as const).forEach((name) => {
      const was = (before as Record<string, PropertyDescriptor | undefined>)[name];
      if (was) Object.defineProperty(globalThis, name, was);
      else delete (globalThis as Record<string, unknown>)[name];
    });
  });
  return { shown, asked };
};

test('the service worker shows what the browser takes from no page', async (t) => {
  const { shown } = browser(t, true);
  const notice = await showNotice(TEXT, OPENS);
  assert.ok(notice);
  assert.equal(shown[0].title, 'Harbor');
  const [left] = await noticesLeft('@me:example.org');
  assert.deepEqual(left.opens, OPENS);
  assert.deepEqual(await noticesLeft('@you:example.org'), []);
});

test('a worker of an older version is asked for none', async (t) => {
  const { shown, asked } = browser(t, false);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const answer = showNotice(TEXT, OPENS);
  const settles = browserShowsNotices();
  for (let turn = 0; turn < 20; turn += 1) {
    // eslint-disable-next-line no-await-in-loop
    await Promise.resolve();
  }
  t.mock.timers.tick(2000);
  assert.equal(await answer, undefined);
  assert.equal(await settles, false);
  assert.deepEqual(shown, []);
  assert.ok(asked.every(({ type }) => type === 'knowsNotices'));
});
