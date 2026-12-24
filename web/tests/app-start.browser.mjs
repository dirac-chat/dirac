// The way into the app while the signed-in client, a part of its own, still
// loads: who is signed in sees the start's splash until it is there, who signs
// in sees the sign-in page until it is, and nobody ever sees an empty page.
import assert from 'node:assert/strict';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';

const browser = await openHarnessBrowser(process.env.APP_START_TEST_BROWSER ?? 'msedge');
const base = process.env.APP_START_TEST_URL ?? 'http://127.0.0.1:8099';
const CLIENT = /\/SignedInPages[^/]*\.js(\?.*)?$/;

/** Counts the frames in which the page shows nothing once it showed something. */
const watchFrames = () => {
  window.emptyFrames = 0;
  let began = false;
  const look = () => {
    const shows = !!document.querySelector('#root')?.textContent;
    if (shows) began = true;
    else if (began) window.emptyFrames += 1;
    requestAnimationFrame(look);
  };
  requestAnimationFrame(look);
};

const errors = [];
/** Opens the page with the client's code held until `release`, or refused until `allow`. */
const open = async (query, mode) => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(watchFrames);
  const held = [];
  let now = mode;
  let asked = 0;
  await page.route(/^https:/, (route) => route.abort());
  await page.route(CLIENT, (route) => {
    asked += 1;
    if (now === 'hold') held.push(route);
    else if (now === 'refuse') route.abort();
    else route.continue();
  });
  await page.goto(`${base}/tests/app-start.html${query}#/home/`);
  return {
    page,
    asked: () => asked,
    release: async () => {
      now = 'pass';
      await Promise.all(held.splice(0).map((route) => route.continue()));
    },
    close: async () => {
      assert.equal(await page.evaluate(() => window.emptyFrames), 0, 'no frame was empty');
      await page.close();
    },
  };
};
const splash = (page) => page.getByTestId('splash-brand');
const rooms = (page) => page.getByTestId('home-room-list').getByText('Fresh start').first();
const password = (page) => page.locator('input[type="password"]');

const signedIn = async () => {
  const { page, asked, release, close } = await open('', 'hold');
  await splash(page).waitFor();
  await page.waitForTimeout(1000);
  assert.equal(asked(), 1, 'the client is asked for while the backend starts');
  assert.ok(await splash(page).isVisible(), 'the splash stays until the client is there');
  const mark = await splash(page).elementHandle();
  assert.ok(await mark.evaluate((element) => element.isConnected), 'it is not drawn anew');
  await release();
  await rooms(page).waitFor();
  await close();
  console.log('ok the splash stays until the signed-in client is there');
};

const signIn = async (page) => {
  await page.locator('input[name="usernameInput"]').fill('wren');
  await password(page).fill('a password');
  await page.getByRole('button', { name: 'Login', exact: true }).click();
};

const signsInOffline = async () => {
  const { page, release, close } = await open('?signed=out', 'refuse');
  await password(page).waitFor();
  await page.waitForTimeout(1000);
  const failed = page.waitForEvent('requestfailed', (request) => CLIENT.test(request.url()));
  await signIn(page);
  await failed;
  await page.waitForTimeout(100);
  assert.ok(await password(page).count(), 'the sign-in page stays while it is tried again');
  await release();
  await rooms(page).waitFor();
  await close();
  console.log('ok a client that did not load as somebody signed in is tried again');
};

const signsIn = async () => {
  const { page, asked, release, close } = await open('?signed=out', 'hold');
  await password(page).waitFor();
  await page.waitForTimeout(1000);
  assert.equal(asked(), 1, 'the client is asked for once the sign-in page shows');
  await signIn(page);
  await page.waitForTimeout(1000);
  assert.ok(await password(page).count(), 'the sign-in page stays until the client is there');
  await release();
  await rooms(page).waitFor();
  await close();
  console.log('ok the sign-in page stays until the signed-in client is there');
};

const fails = async () => {
  const { page, release, close } = await open('', 'refuse');
  const failed = page.getByTestId('backend-load-error');
  await failed.waitFor();
  await release();
  await failed.getByRole('button', { name: 'Retry' }).click();
  await rooms(page).waitFor();
  await close();
  console.log('ok a client that did not load is loaded again on Retry');
};

try {
  await Promise.all([signedIn(), signsIn(), signsInOffline(), fails()]);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
