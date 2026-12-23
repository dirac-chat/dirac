// Recent Mentions beside a room, as a column and as a phone's page, over the
// harness page's mock backend: the switch for the user's names, a deleted
// mention that leaves, the keys, closing it, and what it lists offline.
import assert from 'node:assert/strict';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';
import { eventually } from './support/mainView.mjs';

const browser = await openHarnessBrowser(process.env.MENTIONS_TEST_BROWSER ?? 'msedge');
const base = `${
  process.env.MENTIONS_TEST_URL ?? 'http://127.0.0.1:8083'
}/tests/recent-mentions.html`;
const PHONE = { viewport: { width: 390, height: 844 }, hasTouch: true };
const NAMES = 'Also messages with my name';

// Mentions by ID only, newest first; with names, those by name as well.
const text = (n) => (n % 2 === 0 ? `@me:example.org mention ${n}` : `Me mention ${n}`);
const withNames = [9, 8, 7, 6, 5, 4, 3, 2, 1, 0].map(text);
const byId = withNames.filter((_, index) => index % 2 === 1);

const open = async (query, options = {}) => {
  const context = await browser.newContext(options);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${base}${query}`);
  await page.getByRole('button', { name: 'Open mentions', exact: true }).click();
  const column = page.getByRole('complementary', { name: 'Recent Mentions' });
  await column.waitFor();
  const listed = (expected, what) =>
    eventually(() => column.getByText(/mention \d$/).allTextContents(), expected, what);
  const finish = async () => {
    assert.deepEqual(errors, []);
    assert.deepEqual(await page.evaluate(() => window.mockBackend.unhandled()), []);
    await context.close();
  };
  return { page, column, listed, finish };
};

try {
  for (const mobile of [false, true]) {
    const { page, column, listed, finish } = await open(
      mobile ? '?mobile' : '',
      mobile ? PHONE : {}
    );
    const names = column.getByRole('switch', { name: NAMES });
    const press = (locator) => (mobile ? locator.tap() : locator.click());
    await listed(byId, `by ID, mobile=${mobile}`);
    for (let i = 0; i < 6; i += 1) {
      await press(names);
      assert.equal(await names.getAttribute('aria-checked'), String(i % 2 === 0));
    }
    // Its words switch it too.
    await press(column.getByText(NAMES));
    await listed(withNames, `with names, mobile=${mobile}`);
    // The list before stays until the other one is there, frame by frame.
    await page.evaluate(() => {
      window.fewestShown = Infinity;
      const look = () => {
        const rows = document.querySelectorAll('[data-beside-row]');
        const said = Array.from(rows).filter((row) => /mention \d/.test(row.textContent));
        window.fewestShown = Math.min(window.fewestShown, said.length);
        requestAnimationFrame(look);
      };
      look();
    });
    await press(names);
    await listed(byId, 'names off again');
    assert.ok((await page.evaluate(() => window.fewestShown)) >= 5, 'the list never went');
    await press(names);
    await listed(withNames, 'names on again');

    // A message deleted while the list is open leaves it.
    await page.evaluate(() => window.deleteMention(9));
    await listed(withNames.slice(1), 'the deleted one left');

    // The arrows go from message to message.
    const focused = () =>
      page.evaluate(() =>
        document.activeElement.closest('[data-beside-row]')?.getAttribute('data-beside-row')
      );
    await names.focus();
    await page.keyboard.press('ArrowDown');
    assert.equal(await focused(), '$mention8');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowUp');
    assert.equal(await focused(), '$mention7');

    await page.keyboard.press('Escape');
    await column.waitFor({ state: 'detached' });
    await page.getByRole('button', { name: 'Open mentions', exact: true }).click();
    await listed(withNames.slice(1), 'opened again');
    await press(column.getByRole('button', { name: mobile ? 'Back' : 'Close', exact: true }));
    await column.waitFor({ state: 'detached' });
    await finish();
    console.log(JSON.stringify({ mobile, names: true, deleted: true, keys: true, closed: true }));
  }

  // Offline, the list has at once what this device holds, and says below it
  // that there may be more.
  const { column, listed, finish } = await open('?offline');
  await listed(byId, 'offline');
  await column.getByText('Older mentions could not be loaded.').waitFor();
  await column.getByRole('button', { name: 'Retry' }).click();
  await column.getByRole('button', { name: 'Retry' }).waitFor();
  await listed(byId, 'offline, tried again');
  await finish();
  console.log(JSON.stringify({ offline: true, listed: byId.length }));

  // Messages this device could not decrypt may mention the user as well: the
  // list says so rather than that it looked at everything.
  for (const [sealed, words] of [
    [1, 'One message could not be decrypted. A mention in it is not listed.'],
    [3, '3 messages could not be decrypted. Mentions in them are not listed.'],
  ]) {
    const unread = await open(`?sealed=${sealed}`);
    await unread.listed(byId, 'some not decrypted');
    await unread.column.getByText(words).waitFor();
    await unread.finish();
  }
  const all = await open('');
  await all.listed(byId, 'all decrypted');
  assert.equal(await all.column.getByText('could not be decrypted').count(), 0);
  await all.finish();
  console.log(JSON.stringify({ sealed: true }));
} finally {
  await browser.close();
}
