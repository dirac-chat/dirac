// The app on an Android device or emulator, for suites about its session's
// renewal (`tokenGate.mjs`): the shell, the page, and how the backend has the
// account. `ANDROID_SERIAL` names the device where there are several.
/* eslint-disable no-await-in-loop, no-restricted-syntax */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { _android as android } from 'playwright-core';
import { androidDevices } from './androidDevice.mjs';
import { installRawLink } from './rawLink.mjs';

export const pkg = process.env.ANDROID_TEST_PACKAGE ?? 'chat.dirac.dev';
const serial = process.env.ANDROID_SERIAL;
const PATIENCE = 90_000;
export const adb = (args, options = {}) =>
  execFileSync('adb', [...(serial ? ['-s', serial] : []), ...args], {
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  });
export const shell = (command) => adb(['shell', command]).toString().trim();
export const pid = () => shell(`pidof ${pkg} || true`);
export const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
export const until = async (what, check, timeout = PATIENCE) => {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await Promise.resolve()
      .then(check)
      .catch(() => undefined);
    if (value) return value;
    if (Date.now() > end) throw new Error(`${what}: not in ${timeout} ms`);
    await sleep(100);
  }
};
const phones = await androidDevices(android);
const phone = serial ? phones.find((one) => one.serial() === serial) : phones[0];
assert.ok(phone, 'no Android device');
export const attach = async () => {
  const current = await until("the app's process", () => Number(pid()));
  const page = await until("the app's page", () =>
    phone
      .webViews()
      .filter((view) => view.pkg() === pkg && view.pid() === current)
      .at(-1)
      ?.page()
  );
  await page.waitForFunction(
    () => document.readyState === 'complete' && document.body.innerText.trim().length > 0,
    null,
    { timeout: PATIENCE }
  );
  return page;
};

/**
 * How the backend the page reaches has the account: `ready`, and what it
 * wants of the user (`ready, loggedOut`), as it was last told within `ms`; at
 * once when it is `wanted`.
 */
export const standing = async (page, userId, ms, wanted) => {
  await page.evaluate(installRawLink);
  return page.evaluate(
    ([user, wait, enough]) =>
      new Promise((resolve, reject) => {
        const items = {};
        let last = 'not there';
        /** @type {any} */
        let open;
        const done = () => {
          open?.close();
          resolve(last);
        };
        setTimeout(done, wait);
        const look = (/** @type {any} */ value) => {
          if (!value || typeof value !== 'object') return;
          if (value.phase && value.userId === user) items[user] = value;
          Object.values(value).forEach(look);
        };
        /** @type {any} */ (window)
          .__diracRawLink((down) => {
            if (down.sub !== 1) return;
            look(down);
            if (!items[user]) return;
            last = [items[user].phase, ...[items[user].attention ?? []].flat()].join(', ');
            if (last === enough) done();
          })
          .then((link) => {
            open = link;
            return link.send({ t: 'sub', id: 1, stream: 'accounts', params: {} });
          })
          .catch(reject);
      }),
    [userId, ms, wanted]
  );
};
/** What `standing` says of an account that is signed in. */
export const SIGNED_IN = /^ready(, (verify|recover))*$/;

export const ready = async (page, userId) => {
  const found = await standing(page, userId, 30_000, 'ready');
  assert.match(found, SIGNED_IN, 'the account');
  await page.reload();
};
