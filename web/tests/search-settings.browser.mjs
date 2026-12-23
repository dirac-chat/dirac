import assert from 'node:assert/strict';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';

const origin = process.env.SEARCH_SETTINGS_TEST_URL ?? 'http://127.0.0.1:8095';
const browser = await openHarnessBrowser(process.env.SEARCH_SETTINGS_TEST_BROWSER ?? 'msedge');

const rowNames = (page) =>
  page.evaluate(() =>
    [...document.querySelectorAll('p, span, div')]
      .filter((el) => el.children.length === 0 && /^![a-z]-[a-z]+:test$/.test(el.textContent))
      .map((el) => el.textContent)
  );

// Every scroll container on the Search page must fit its content.
const pageOverflow = (page) =>
  page.evaluate(
    () =>
      [...document.querySelectorAll('*')]
        .filter((el) => el.textContent?.includes('Indexed Rooms'))
        .filter((el) => {
          const { overflowY } = getComputedStyle(el);
          return (
            (overflowY === 'auto' || overflowY === 'scroll') &&
            el.scrollHeight > el.clientHeight + 1
          );
        }).length
  );

const rowSwitch = (page, roomId) =>
  page
    .locator('div')
    .filter({ has: page.getByText(roomId, { exact: true }) })
    .filter({ has: page.getByRole('switch') })
    .last()
    .getByRole('switch');

// Waits out the settings modal's opening animation before reading the position.
const buttonTop = async (page, name) => {
  const read = () =>
    page
      .getByRole('button', { name, exact: true })
      .evaluate((el) => Math.round(el.getBoundingClientRect().top));
  let previous = await read();
  for (;;) {
    await page.waitForTimeout(50);
    const current = await read();
    if (current === previous) return current;
    previous = current;
  }
};

try {
  for (const mobile of [false, true]) {
    const newContext = () =>
      browser.newContext(
        mobile ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } : {}
      );
    const open = async (query) => {
      const context = await newContext();
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.goto(`${origin}/tests/search-settings.html?${mobile ? 'mobile&' : ''}${query}`);
      await page.getByText('Indexed Rooms', { exact: true }).waitFor();
      return { context, page, errors };
    };
    const activate = (locator) => (mobile ? locator.tap() : locator.click());
    // Playwright's own Back does nothing in Firefox now and then, right after
    // another step: the page hears of none.
    const back = (page) =>
      browser.browserType().name() === 'firefox'
        ? page.evaluate(() => window.history.back())
        : page.goBack();

    // --- Populated index: layout, stable paging, picker flow.
    {
      const { context, page, errors } = await open('');
      await page.getByText('!a-indexed:test', { exact: true }).waitFor();
      assert.deepEqual(await rowNames(page), [
        '!a-indexed:test',
        '!b-indexed:test',
        '!c-indexed:test',
        '!d-indexed:test',
      ]);

      // Long names stay on one line and don't make the page scroll.
      const longName = await page.evaluate(() => window.searchHarness.longName);
      const nameBox = await page.getByText(longName, { exact: true }).evaluate((el) => ({
        truncated: el.scrollWidth > el.clientWidth,
        oneLine: el.clientHeight < parseFloat(getComputedStyle(el).lineHeight) * 1.5,
        title: el.getAttribute('title'),
      }));
      assert.deepEqual(nameBox, { truncated: true, oneLine: true, title: longName });
      assert.equal(await pageOverflow(page), 0, `no page scroll, mobile=${mobile}`);

      // Paging keeps the controls in place.
      const nextTop = await buttonTop(page, 'Next');
      await activate(page.getByRole('button', { name: 'Next', exact: true }));
      await page.getByText('!e-indexed:test', { exact: true }).waitFor();
      assert.equal(await buttonTop(page, 'Next'), nextTop);
      assert.equal(await pageOverflow(page), 0);

      // Rows keep their page as their message counts change.
      await page.evaluate(() => window.searchHarness.grow('!e-indexed:test', 30));
      await page.getByText('35 indexed messages').waitFor({ timeout: 5000 });
      assert.deepEqual(await rowNames(page), ['!e-indexed:test', '!o-stale:test']);

      // A room renamed while the list is open shows its new name.
      await page.getByText('Echo indexed', { exact: true }).waitFor();
      await page.evaluate(() => window.searchHarness.rename('!e-indexed:test', 'Echo renamed'));
      await page.getByText('Echo renamed', { exact: true }).waitFor({ timeout: 5000 });

      // Open the picker; Escape (desktop) or Back (mobile) closes only the picker.
      const indexButton = page.getByRole('button', { name: 'Index a Room', exact: true });
      const search = page.getByPlaceholder('Search encrypted rooms and DMs…');
      await activate(indexButton);
      await search.waitFor();
      if (mobile) await back(page);
      else await page.keyboard.press('Escape');
      await search.waitFor({ state: 'detached' });
      assert.equal(await page.getByTestId('settings-state').textContent(), 'open');
      await page.getByText('Indexed Rooms', { exact: true }).waitFor();

      // Only encrypted, non-space rooms are offered.
      await activate(indexButton);
      await search.fill('a');
      await page.getByRole('button', { name: /Mango pick target/ }).waitFor();
      const offered = await page.evaluate(() =>
        [...document.querySelectorAll('[data-room-id]')].map((el) =>
          el.getAttribute('data-room-id')
        )
      );
      assert.ok(!offered.includes('!p-plain:test'), 'unencrypted room hidden');
      assert.ok(!offered.includes('!s-space:test'), 'space hidden');
      assert.ok(offered.includes('!a-indexed:test'), 'already indexed room still offered');

      // Picking enables backfetch and jumps to the room's page.
      await search.fill('Mango');
      await activate(page.getByRole('button', { name: /Mango pick target/ }));
      await search.waitFor({ state: 'detached' });
      await page.getByText('!m-pick:test', { exact: true }).waitFor();
      assert.deepEqual(await rowNames(page), ['!e-indexed:test', '!m-pick:test', '!o-stale:test']);
      const roomStatus = (roomId) =>
        page.evaluate((id) => window.searchHarness.roomStatus(id), roomId);
      assert.equal((await roomStatus('!m-pick:test')).picked, true);
      assert.equal(await page.getByText('0 indexed messages', { exact: true }).count(), 1);

      // A toggle error replaces the count line instead of growing the row.
      const pagedNextTop = await buttonTop(page, 'Next');
      await activate(rowSwitch(page, '!o-stale:test'));
      await page.getByText(/room timeline is not ready/).waitFor({ timeout: 10_000 });
      assert.equal(await buttonTop(page, 'Next'), pagedNextTop);
      assert.equal(await pageOverflow(page), 0);

      // Switching backfetch off again keeps a picked room with no messages listed.
      await activate(rowSwitch(page, '!m-pick:test'));
      await page.waitForFunction(() => {
        const status = window.searchHarness.roomStatus('!m-pick:test');
        return status && !status.picked;
      });
      assert.deepEqual(await rowNames(page), ['!e-indexed:test', '!m-pick:test', '!o-stale:test']);
      // The switch follows once the index's new state reaches the page.
      await rowSwitch(page, '!m-pick:test')
        .locator('xpath=self::*[@aria-checked="false"]')
        .waitFor({ timeout: 5_000 });
      await page.getByText('5-7 of 7', { exact: true }).waitFor();

      // Picking a room on another page jumps back to it.
      await activate(indexButton);
      await search.fill('Alpha');
      await activate(page.getByRole('button', { name: /Alpha indexed/ }));
      await search.waitFor({ state: 'detached' });
      await page.getByText('!a-indexed:test', { exact: true }).waitFor();
      assert.equal((await rowNames(page))[0], '!a-indexed:test');
      assert.equal((await roomStatus('!a-indexed:test')).picked, true);

      // A room whose timeline never loads reports the error in the picker, even
      // when the picker was dismissed while the pick was still running. The
      // pick fails only once the picker is closed.
      await activate(indexButton);
      await search.fill('November');
      await page.evaluate(() => window.searchHarness.holdFailures());
      await activate(page.getByRole('button', { name: /November no timeline/ }));
      await page.getByText('Starting to index November no timeline…').waitFor();
      if (mobile) await back(page);
      else await page.keyboard.press('Escape');
      await search.waitFor({ state: 'detached' });
      await page.evaluate(() => window.searchHarness.failHeld());
      await page.getByText(/Couldn.t index November no timeline/).waitFor({ timeout: 10_000 });
      assert.equal(await search.isVisible(), true, 'picker reopens to show the error');
      if (mobile) await back(page);
      else await page.keyboard.press('Escape');
      await search.waitFor({ state: 'detached' });
      assert.equal(await page.getByTestId('settings-state').textContent(), 'open');

      // Switched off, what is indexed stays listed, and can be deleted;
      // nothing more is picked meanwhile.
      const indexing = page.getByRole('switch').first();
      await activate(indexing);
      await indexButton.waitFor({ state: 'detached' });
      await page.getByText('!a-indexed:test', { exact: true }).waitFor();
      assert.equal(await rowSwitch(page, '!a-indexed:test').isDisabled(), true);
      const deleteButtons = page.getByRole('button', { name: 'Delete', exact: true });
      assert.ok((await deleteButtons.count()) > 0, 'nothing to delete with while off');
      assert.equal(await deleteButtons.first().isEnabled(), true);
      await activate(indexing);
      await indexButton.waitFor();

      // Back from the page still behaves as before on mobile: page -> menu -> closed.
      if (mobile) {
        await back(page);
        // The mobile shell keeps the page mounted, slides it aside and makes it inert.
        await page.waitForFunction(() =>
          [...document.querySelectorAll('p')].some(
            (el) => el.textContent === 'Indexed Rooms' && el.closest('[inert]')
          )
        );
        assert.equal(await page.getByTestId('settings-state').textContent(), 'open');
        await back(page);
        await page.getByTestId('settings-state').filter({ hasText: 'closed' }).waitFor();
      }

      assert.deepEqual(await page.evaluate(() => window.mockBackend.unhandled()), []);
      assert.deepEqual(errors, []);
      await context.close();
    }

    // Empty/error states share the same presentation across desktop and mobile;
    // verify them once on desktop while populated checks both layouts.
    if (!mobile) {
      // --- Empty index: the message offers the picker directly.
      {
        const { context, page, errors } = await open('empty');
        await page.getByText('No rooms have been indexed on this device yet.').waitFor();
        assert.equal(await page.getByRole('button', { name: 'Previous', exact: true }).count(), 0);
        assert.equal(await pageOverflow(page), 0);
        await activate(page.getByRole('button', { name: 'Index a Room', exact: true }));
        const search = page.getByPlaceholder('Search encrypted rooms and DMs…');
        await search.fill('Zulu');
        await activate(page.getByRole('button', { name: /Zulu pick target/ }));
        await search.waitFor({ state: 'detached' });
        await page.getByText('!z-pick:test', { exact: true }).waitFor();
        await page.getByRole('button', { name: 'Next', exact: true }).waitFor();
        assert.equal(await pageOverflow(page), 0);
        assert.deepEqual(await page.evaluate(() => window.mockBackend.unhandled()), []);
        assert.deepEqual(errors, []);
        await context.close();
      }

      // --- An index a newer version wrote: the reason, and a reset that
      // fails once, then makes it again.
      {
        const { context, page, errors } = await open('newer');
        await page.getByText('The Search Index Cannot Be Opened', { exact: true }).waitFor();
        await page.getByText(/made by a newer version of Dirac/).waitFor();
        assert.equal(
          await page.getByText('No rooms have been indexed on this device yet.').count(),
          0
        );
        const remake = page.getByRole('button', { name: 'Delete and Make Again', exact: true });
        await activate(remake);
        await page.getByText('the index files could not be deleted').waitFor();
        await activate(remake);
        await page
          .getByText('The Search Index Cannot Be Opened', { exact: true })
          .waitFor({ state: 'detached' });
        assert.equal(await page.getByText('the index files could not be deleted').count(), 0);
        assert.equal(await pageOverflow(page), 0);
        assert.deepEqual(await page.evaluate(() => window.mockBackend.unhandled()), []);
        assert.deepEqual(errors, []);
        await context.close();
      }

      // --- An index that could not be started: it is kept, and the words
      // say to reload, never to reset or delete it.
      {
        const { context, page, errors } = await open('failed');
        await page.getByText('The Search Index Cannot Be Opened', { exact: true }).waitFor();
        const reason = page.getByText(/Dirac could not start the search index/);
        await reason.waitFor();
        assert.equal(
          await reason.innerText(),
          'Encrypted search is unavailable in this window right now: Dirac could not start the search index. Your index is kept. Reload Dirac to try again.'
        );
        assert.equal(await page.getByText(/reset the index/).count(), 0);
        assert.equal(await pageOverflow(page), 0);
        assert.deepEqual(await page.evaluate(() => window.mockBackend.unhandled()), []);
        assert.deepEqual(errors, []);
        await context.close();
      }

      // --- An index that cannot be read: the words name the reset, and the
      // reset makes it again.
      {
        const { context, page, errors } = await open('unreadable');
        await page.getByText('The Search Index Cannot Be Opened', { exact: true }).waitFor();
        const reason = page.getByText(/Dirac could not read the search index for encrypted rooms/);
        await reason.waitFor();
        assert.match(
          await reason.innerText(),
          /Reload Dirac to try again\. If this message stays, reset the index under Settings > Search;/
        );
        assert.equal(await page.getByText(/Your index is kept/).count(), 0);
        await activate(page.getByRole('button', { name: 'Delete and Make Again', exact: true }));
        await page
          .getByText('The Search Index Cannot Be Opened', { exact: true })
          .waitFor({ state: 'detached' });
        assert.equal(await pageOverflow(page), 0);
        assert.deepEqual(await page.evaluate(() => window.mockBackend.unhandled()), []);
        assert.deepEqual(errors, []);
        await context.close();
      }
    }

    console.log(
      JSON.stringify({
        mobile,
        populated: true,
        empty: true,
        newer: true,
        failed: true,
        unreadable: true,
      })
    );
  }
} finally {
  await browser.close();
}
