// Recent Mentions while someone is blocked or unblocked from mentioning the
// user, here or on another device, over the harness page's mock backend
// (`?blocking`). What is shown stays: only the blocked person's cards leave,
// the cards of others go on showing what they say, and the pages read so far
// stay in the list. Someone unblocked while the menu is closed has their
// mentions back when it opens again.
import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';

const engines = { chromium, firefox, webkit };
const browserName = process.env.MENTIONS_TEST_BROWSER ?? 'msedge';
const browser = engines[browserName]
  ? await engines[browserName].launch({ headless: true })
  : await chromium.launch({ channel: browserName, headless: true });
const base = `${
  process.env.MENTIONS_TEST_URL ?? 'http://127.0.0.1:8083'
}/tests/recent-mentions.html`;
const NOISY = '@noisy:example.org';

/** Opens the harness page; returns the page and its errors. */
const open = async (query) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => {
    errors.push(error.message);
    console.error(error.message);
  });
  await page.goto(`${base}?${query}`);
  return { context, page, errors };
};
const block = (page, users) =>
  page.evaluate((list) => /** @type {any} */ (window).mentionHarness.block(list), users);
const openMenu = async (page) => {
  await page.getByRole('button', { name: 'Open mentions', exact: true }).click();
  await page.getByRole('tablist').waitFor();
};
const list = (page) =>
  page.getByRole('tablist').evaluateHandle((el) => el.nextElementSibling.firstElementChild);

/**
 * Watches, frame by frame, how many cards of people not blocked show their
 * text: `stop()` gives the fewest seen.
 */
const watchShown = (page) =>
  page.evaluate(() => {
    const w = /** @type {any} */ (window);
    w.fewestShown = Infinity;
    w.watching = true;
    const look = () => {
      if (!w.watching) return;
      const shown = Array.from(document.querySelectorAll('*')).filter(
        (el) =>
          el.childElementCount === 0 &&
          /^me mention \d+$/.test(el.textContent ?? '') &&
          Number(el.textContent.split(' ')[2]) % 5 !== 0
      ).length;
      w.fewestShown = Math.min(w.fewestShown, shown);
      requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  });
const stopWatching = (page) =>
  page.evaluate(() => {
    const w = /** @type {any} */ (window);
    w.watching = false;
    return w.fewestShown;
  });

try {
  // An indexed room, two pages read: someone blocked on another device.
  {
    const { context, page, errors } = await open('indexed&blocking');
    await openMenu(page);
    await page.getByText('me mention 249', { exact: true }).waitFor();
    // The second page, by scrolling to the end of the first.
    const scroller = await list(page);
    const searchesBefore = await page.evaluate(() => window.mentionHarness.searches());
    for (let i = 0; i < 20; i += 1) {
      await scroller.evaluate((el) => {
        el.scrollTop = el.scrollHeight;
        el.dispatchEvent(new Event('scroll', { bubbles: true }));
      });
      await page.waitForTimeout(150);
      if ((await page.evaluate(() => window.mentionHarness.searches())) > searchesBefore) break;
    }
    await page.waitForTimeout(500);
    await scroller.evaluate((el) => {
      el.scrollTop = 0;
    });
    await page.getByText('me mention 249', { exact: true }).waitFor();
    await page.waitForTimeout(1000);
    const tall = await scroller.evaluate((el) => el.scrollHeight);

    await watchShown(page);
    await block(page, [NOISY]);
    // The blocked person's cards leave; the others stay as they were.
    await page.getByText('me mention 245', { exact: true }).waitFor({ state: 'detached' });
    await page.waitForTimeout(1200);
    const fewest = await stopWatching(page);
    assert.ok(fewest > 0, `every card turned to a placeholder (fewest shown: ${fewest})`);
    const blockedTall = await scroller.evaluate((el) => el.scrollHeight);
    assert.ok(
      blockedTall > tall * 0.65,
      `the list lost more than the blocked person's mentions: ${tall} -> ${blockedTall}`
    );

    // Unblocked again: their mentions come back into what was read, and
    // nothing of the others goes meanwhile.
    await watchShown(page);
    await block(page, []);
    await page.getByText('me mention 245', { exact: true }).waitFor({ timeout: 10000 });
    await page.waitForTimeout(1200);
    const fewestAgain = await stopWatching(page);
    assert.ok(fewestAgain > 0, `cards turned to placeholders (fewest shown: ${fewestAgain})`);
    const backTall = await scroller.evaluate((el) => el.scrollHeight);
    assert.ok(backTall > tall * 0.9, `the list did not come back: ${tall} -> ${backTall}`);
    assert.deepEqual(await page.evaluate(() => window.mockBackend.unhandled()), []);
    assert.deepEqual(errors, []);
    console.log(
      JSON.stringify({ case: 'indexed, blocked and unblocked while open', passed: true })
    );
    await context.close();
  }

  // A room scanned live, its scan kept when the menu closes: someone
  // unblocked meanwhile has their mention there when it opens again.
  {
    const { context, page, errors } = await open('blocking');
    await block(page, [NOISY]);
    await openMenu(page);
    await page.getByText('@me:example.org mention 8', { exact: true }).waitFor();
    await page.waitForTimeout(800);
    assert.equal(await page.getByText('@me:example.org mention 0', { exact: true }).count(), 0);
    await page.keyboard.press('Escape');
    await page.getByRole('tablist').waitFor({ state: 'detached' });
    await block(page, []);
    await openMenu(page);
    await page.getByText('@me:example.org mention 8', { exact: true }).waitFor();
    await page.getByText('@me:example.org mention 0', { exact: true }).waitFor({ timeout: 10000 });
    await page.keyboard.press('Escape');
    assert.deepEqual(await page.evaluate(() => window.mockBackend.unhandled()), []);
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ case: 'live, unblocked while closed', passed: true }));
    await context.close();
  }

  // An indexed room read to its end while someone was blocked: unblocked,
  // their oldest mention shows below the others, not held for a page that
  // never comes.
  {
    const { context, page, errors } = await open('indexed&blocking&few');
    await block(page, [NOISY]);
    await openMenu(page);
    await page.getByText('me mention 9', { exact: true }).waitFor();
    await page.getByText('me mention 1', { exact: true }).waitFor();
    assert.equal(await page.getByText('me mention 0', { exact: true }).count(), 0);
    await block(page, []);
    await page.getByText('me mention 5', { exact: true }).waitFor({ timeout: 10000 });
    await page.getByText('me mention 0', { exact: true }).waitFor({ timeout: 10000 });
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ case: 'indexed, read to its end, unblocked', passed: true }));
    await context.close();
  }

  // A page that names an edit of a message elsewhere as changed, with
  // nobody blocked: only that message is read again, and the cards shown
  // go on showing what they say.
  {
    const { context, page, errors } = await open('blocking&changes');
    await openMenu(page);
    await page.getByText('@me:example.org mention 8', { exact: true }).waitFor();
    await page.waitForTimeout(800);
    const before = await page.evaluate(
      () => window.mockBackend.calls().filter((c) => c.method === 'room.mention').length
    );
    await page.evaluate(() => {
      const w = /** @type {any} */ (window);
      w.fewestShown = Infinity;
      w.watching = true;
      const look = () => {
        if (!w.watching) return;
        const shown = Array.from(document.querySelectorAll('*')).filter(
          (el) =>
            el.childElementCount === 0 && /^@me:example.org mention \d+$/.test(el.textContent ?? '')
        ).length;
        w.fewestShown = Math.min(w.fewestShown, shown);
        requestAnimationFrame(look);
      };
      requestAnimationFrame(look);
    });
    await page.evaluate(() => window.mentionHarness.releaseTail());
    await page.waitForTimeout(1500);
    const fewest = await stopWatching(page);
    assert.ok(fewest > 0, `the cards turned to placeholders (fewest shown: ${fewest})`);
    const after = await page.evaluate(
      () => window.mockBackend.calls().filter((c) => c.method === 'room.mention').length
    );
    assert.equal(after, before, 'cards were read again for an edit elsewhere');
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ case: 'a change elsewhere, nobody blocked', passed: true }));
    await context.close();
  }
} finally {
  await browser.close();
}
