import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
const browser = await chromium.launch({ channel: 'msedge', headless: true });
try {
  for (const mobile of [false, true])
    for (const symbols of [false, true]) {
      const context = await browser.newContext(
        mobile ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } : {}
      );
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (error) => {
        errors.push(error.message);
        console.error(error.message);
      });
      await page.goto(
        `${
          process.env.MENTIONS_TEST_URL ?? 'http://127.0.0.1:8083'
        }/tests/recent-mentions.html?indexed${mobile ? '&mobile' : ''}${symbols ? '&symbols' : ''}`
      );
      const activate = (locator) => (mobile ? locator.tap() : locator.click());
      await activate(page.getByRole('button', { name: 'Open mentions', exact: true }));
      await page.getByRole('tablist').waitFor();
      if (symbols) {
        await page.getByRole('button', { name: 'Scan more', exact: true }).waitFor();
        assert.equal(
          await page
            .getByRole('checkbox', { name: 'Scan until a new mention is found', exact: true })
            .isVisible(),
          true
        );
      } else {
        await page.getByText('me 🦊 mention 44', { exact: true }).waitFor();
        assert.equal(await page.getByRole('button', { name: 'Scan more', exact: true }).count(), 0);
        assert.equal(await page.getByRole('checkbox').count(), 0);
        await page
          .getByText('Results may be incomplete until encrypted history backfill finishes.')
          .waitFor();
        // Scroll the real result viewport to fetch remaining matches automatically.
        for (
          let i = 0;
          i < 12 && (await page.getByRole('button', { name: 'Load more', exact: true }).count());
          i += 1
        ) {
          await page.getByRole('tablist').evaluate((el) => {
            const scroll = el.nextElementSibling.firstElementChild;
            scroll.scrollTop = scroll.scrollHeight;
            scroll.dispatchEvent(new Event('scroll', { bubbles: true }));
          });
          await page.waitForTimeout(100);
        }
        assert.equal(await page.getByRole('button', { name: 'Load more', exact: true }).count(), 0);
        const api = await page.evaluate(async () => {
          const { client, events } = window.mentionHarness;
          const first = await client.mentionPage('!mentions:test', ['me']);
          const second = await client.mentionPage('!mentions:test', ['me'], 20, first.cursor);
          const third = await client.mentionPage('!mentions:test', ['me'], 20, second.cursor);
          const controller = new AbortController();
          const pending = client
            .mentionPage('!mentions:test', ['me'], 20, undefined, controller.signal)
            .then(
              () => false,
              (error) => error.name === 'AbortError'
            );
          controller.abort();
          const cancelled = await pending;
          await client.updateEventContent('$0044', { body: 'removed', msgtype: 'm.text' });
          events.get('$0044').event.content = { body: 'removed', msgtype: 'm.text' };
          const edited = await client.mentionPage('!mentions:test', ['me']);
          // Exercise formatted parsing inside the real worker (which has no DOM).
          await client.updateEventContent('$0044', {
            body: 'meToo',
            msgtype: 'm.text',
            format: 'org.matrix.custom.html',
            formatted_body: '<img src="mxc://a/b" alt="me" />',
          });
          const alt = await client.mentionPage('!mentions:test', ['me']);
          await client.updateEventContent('$0044', {
            body: 'person',
            msgtype: 'm.text',
            format: 'org.matrix.custom.html',
            formatted_body: '<a href="https://matrix.to/#/&#64;me&#58;test">person</a>',
          });
          const explicit = await client.mentionPage('!mentions:test', []);
          await client.updateEventContent('$0044', {
            body: 'me',
            msgtype: 'm.text',
            format: 'org.matrix.custom.html',
            formatted_body: '<mx-reply>me</mx-reply><a href="https://me.invalid">other</a>',
          });
          const hidden = await client.mentionPage('!mentions:test', ['me']);
          const parity = [];
          for (const html of [
            '<table>Bob<tr><td>Hi</td></tr>by</table>',
            '<table><tr><td>Bob</td><td>Bobby</td></tr></table>',
            '<p>B<b>ob</b></p><p>Bobby</p>',
            '<img alt="B&#111;b" src="mxc://a/b" />',
            '<pre><a href="https://matrix.to/#/@me:test">Bob</a></pre>',
            '<code><a href="https://matrix.to/#/@me:test">Bob</a></code>',
            '<mx-reply>Bob</mx-reply><script>Bob</script>other',
          ]) {
            const content = {
              body: 'fallback',
              msgtype: 'm.text',
              format: 'org.matrix.custom.html',
              formatted_body: html,
            };
            await client.updateEventContent('$0044', content);
            for (const names of [[], ['Bob'], ['Bobby']]) {
              const page = await client.mentionPage('!mentions:test', names);
              parity.push({
                ...window.mentionHarness.notificationTextParity(html),
                expected: window.mentionHarness.matchesRecentMention(content, '@me:test', names),
                found: page.mentions.some((row) => row.eventId === '$0044'),
              });
            }
          }
          return {
            ids: [...first.mentions, ...second.mentions, ...third.mentions].map(
              (row) => row.eventId
            ),
            hasMore: [first.hasMore, second.hasMore, third.hasMore],
            cancelled,
            edited: edited.mentions[0].eventId,
            alt: alt.mentions[0].eventId,
            explicit: explicit.mentions.map((row) => row.eventId),
            hidden: hidden.mentions[0].eventId,
            parity,
          };
        });
        assert.equal(api.ids.length, 45);
        assert.equal(new Set(api.ids).size, 45);
        assert.deepEqual(api.hasMore, [true, true, false]);
        assert.equal(api.cancelled, true);
        assert.equal(api.edited, '$0043');
        assert.equal(api.alt, '$0044');
        assert.deepEqual(api.explicit, ['$0044']);
        assert.equal(api.hidden, '$0043');
        for (const { rendered, canonical, expected, found } of api.parity) {
          assert.equal(canonical, rendered);
          assert.equal(found, expected);
        }
      }
      // Switching back cancels/resets the result session and keeps the shell open.
      await activate(page.getByRole('tab', { name: '@mentions', exact: true }));
      await activate(page.getByRole('tab', { name: '@mentions + names', exact: true }));
      assert.equal(await page.getByRole('tablist').isVisible(), true);
      await page.keyboard.press('Escape');
      await page.getByRole('tablist').waitFor({ state: 'detached' });
      assert.deepEqual(errors, []);
      console.log(JSON.stringify({ mobile, symbols, passed: true }));
      await context.close();
    }
} finally {
  await browser.close();
}
