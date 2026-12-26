// "Never, even for profiles" (Settings > Media), place by place: what stands
// where a picture would, what a press loads, and what changing the setting does
// to a page that is open. The world has a picture in every place, and with
// "Always" each is asked for. That no screen of the app asks for one by itself
// is `strict-pictures`.
import assert from 'node:assert/strict';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';
import { STRICT, openWorld } from './support/strictPictures.mjs';

const base = process.env.APP_SCREENS_TEST_URL ?? 'http://127.0.0.1:8099';
const browser = await openHarnessBrowser(process.env.APP_SCREENS_TEST_BROWSER ?? 'msedge');
const only = process.env.STRICT_ONLY;

const HOME = '/home/';
const GENERAL = '/!field-notes:example.org/!general:example.org/';
const ALWAYS = { mediaAutoLoad: 'always' };
const COMPOSER = '[data-editable-name="RoomInput"]';
const toEnd = ({ app }) => app.scroll('[data-message-id]', 5000);
const toStart = ({ app }) => app.scroll('[data-message-id]', -5000);
const openCard = async (view, userId) => {
  await view.app.press(`css=button[data-user-id="${userId}"][aria-pressed]`);
  await view.page.getByTestId('user-profile').waitFor();
};

const failed = [];
const check = async (name, options, run) => {
  if (only && !name.includes(only)) return;
  const view = await openWorld(browser, base, options);
  try {
    await run(view);
    assert.deepEqual(view.errors, [], 'page errors');
    console.log(`PASS ${name}`);
  } catch (error) {
    failed.push(name);
    console.log(`FAIL ${name}\n${error.stack}`);
    if (process.env.APP_SCREENS_SCREENSHOT) {
      await view.page.screenshot({ path: process.env.APP_SCREENS_SCREENSHOT });
    }
  } finally {
    await view.close();
  }
};
const includes = (asked, ...wanted) =>
  wanted.forEach((name) => assert.ok(asked.includes(name), `${name} among ${asked.join(', ')}`));

try {
  await check(
    'with "Always" every place asks for its pictures',
    { path: HOME, settings: ALWAYS },
    async (view) => {
      includes(view.news(), 'avatar-wren', 'avatar-heron', 'space-field-notes', 'space-garden');
    }
  );
  await check('and so does a room', { path: GENERAL, settings: ALWAYS }, async (view) => {
    await toStart(view);
    await toEnd(view);
    includes(
      view.news(),
      'avatar-heron',
      'avatar-kestrel',
      'emote-tea',
      'emote-sunny',
      'photo-marsh',
      'sticker-bird',
      'preview-tides',
      'role-keeper',
      'role-warden'
    );
    await openCard(view, '@heron:example.org');
    includes(view.news(), 'banner-heron');
  });

  await check(
    'only what the messages hold waits in "Never in messages"',
    { path: GENERAL, settings: { mediaAutoLoad: 'never' } },
    async (view) => {
      await toStart(view);
      await toEnd(view);
      const asked = view.news();
      includes(asked, 'avatar-heron', 'emote-tea', 'role-warden');
      ['photo-marsh', 'sticker-bird', 'preview-tides'].forEach((name) =>
        assert.ok(!asked.includes(name), name)
      );
    }
  );

  await check('an emoji that is pressed shows everywhere', { path: GENERAL }, async (view) => {
    const { app, page, news } = view;
    await toStart(view);
    assert.deepEqual(news(), []);
    const name = page.getByRole('button', {
      name: 'Show the :tea: emoji everywhere until you close Dirac',
      exact: true,
    });
    assert.equal(await name.first().innerText(), ':tea:');
    const reaction = page.getByRole('button', { name: /^“:tea:”, 3/ });
    await reaction.waitFor();
    await app.press(name.first());
    assert.deepEqual(news(), ['emote-tea']);
    assert.equal(await name.count(), 0);
    // On the reaction as well, where a press reacts.
    assert.equal(await reaction.count(), 0);
    await toEnd(view);
    assert.deepEqual(news(), []);
  });

  await check('a card shows both of its pictures at a press', { path: GENERAL }, async (view) => {
    const { app, page, news } = view;
    await toEnd(view);
    await openCard(view, '@heron:example.org');
    assert.deepEqual(news(), []);
    await app.press('css=[data-testid="user-profile"] >> text="Show pictures"');
    assert.deepEqual(news(), ['avatar-heron', 'banner-heron']);
    await page.getByTestId('profile-banner').waitFor();
    // Until it is closed, and nowhere else.
    await app.key('Escape');
    await openCard(view, '@heron:example.org');
    await page.getByText('Show pictures', { exact: true }).waitFor();
    assert.equal(await page.getByTestId('profile-banner').count(), 0);
    assert.deepEqual(news(), []);
  });

  await check('a picture that is opened brings no other', { path: GENERAL }, async (view) => {
    const { app, page, news } = view;
    await toStart(view);
    const message = page.locator('[data-message-id="$photo"], [data-message-id="photo"]');
    await app.press(message.getByRole('button', { name: 'View', exact: true }).first());
    assert.deepEqual(news(), ['photo-marsh']);
    await app.press('[alt="marsh.png"]');
    await page.getByRole('button', { name: 'Zoom In', exact: true }).waitFor();
    assert.deepEqual(
      news().filter((name) => name !== 'photo-marsh'),
      []
    );
  });

  await check('a sticker waits in its frame', { path: GENERAL }, async (view) => {
    const { app, page, news } = view;
    await toEnd(view);
    const sticker = page.locator('[data-message-id="$sticker"], [data-message-id="sticker"]');
    await app.press(sticker.getByRole('button', { name: 'View', exact: true }).first());
    assert.deepEqual(news(), ['sticker-bird']);
    // It stays when the messages were scrolled away and back.
    await toStart(view);
    await toEnd(view);
    assert.equal(await sticker.locator('img').count(), 1);
  });

  await check(
    'changing it leaves every message in its place',
    { path: GENERAL, settings: ALWAYS },
    async (view) => {
      const { page, news, choose } = view;
      await toEnd(view);
      news();
      const mark = () =>
        page.evaluate(() => {
          document.querySelectorAll('[data-message-id]').forEach((one) => {
            one.setAttribute('data-marked-here', '');
          });
        });
      /** The messages, each with its words, and whether it is the same element as before. */
      const rows = () =>
        page.evaluate(() =>
          Array.from(document.querySelectorAll('[data-message-id]'), (one) => ({
            id: one.dataset.messageId,
            same: one.hasAttribute('data-marked-here'),
            bottom: Math.round(one.getBoundingClientRect().bottom),
          }))
        );
      await mark();
      const before = await rows();
      for (const next of [STRICT, ALWAYS, { mediaAutoLoad: 'never' }, STRICT]) {
        // eslint-disable-next-line no-await-in-loop
        await choose(next);
        // eslint-disable-next-line no-await-in-loop
        const after = await rows();
        const kept = after.filter(({ same }) => same).map(({ id }) => id);
        before.forEach(({ id }) => assert.ok(kept.includes(id), `${id} stays`));
        // The newest one does not move, whatever is above it.
        assert.ok(Math.abs(after.at(-1).bottom - before.at(-1).bottom) <= 2, 'the last one stays');
        if (next === STRICT) assert.deepEqual(news(), []);
        else news();
      }
      const faces = page.locator('[data-message-id] img');
      assert.equal(await faces.count(), 0);
    }
  );

  await check('someone has one color everywhere', { path: GENERAL }, async (view) => {
    const { app, page } = view;
    await toEnd(view);
    /** The colors behind the letter H, wherever one stands for a picture. */
    const colors = () =>
      page.evaluate(() => {
        const found = new Set();
        document.querySelectorAll('span, div').forEach((one) => {
          if (one.textContent.trim() !== 'H' || !one.style.backgroundColor) return;
          found.add(getComputedStyle(one).backgroundColor);
        });
        return [...found];
      });
    const all = new Set(await colors());
    assert.equal(all.size, 1, 'messages and members');
    await page.goto(page.url().replace(/#.*/, `#${HOME}`));
    await app.still();
    (await colors()).forEach((color) => all.add(color));
    assert.equal(all.size, 1, 'the room list and the start page');
    await app.press(app.text('Find a room'));
    await app.type('heron');
    (await colors()).forEach((color) => all.add(color));
    assert.equal(all.size, 1, 'the list of what is found');
  });

  await check('emoji of one name have that of their pack', { path: GENERAL }, async (view) => {
    const { app, page, news } = view;
    await app.press(COMPOSER);
    await app.type(':');
    // Of those used most, which are known by name and address alone.
    await page
      .locator('[data-autocomplete-menu] button', { hasText: ':avocet:' })
      .getByText('My emoji', { exact: true })
      .waitFor();
    await app.type('avoc');
    const rows = page.locator('[data-autocomplete-menu] button', { hasText: ':avocet:' });
    assert.deepEqual(
      (await rows.allInnerTexts()).map((text) => text.replace(/\s+/g, ' ').trim()).sort(),
      [':avocet: Marsh birds', ':avocet: My emoji']
    );
    assert.deepEqual(news(), []);
  });

  await check(
    'it is chosen in the settings, and kept for older versions',
    { path: HOME, settings: ALWAYS },
    async (view) => {
      const { app, page, news } = view;
      await app.press('Settings');
      await app.press('Media');
      news();
      const kept = () => page.evaluate(() => JSON.parse(localStorage.getItem('settings')));
      await app.press('Never, even for profiles', 'radio');
      assert.equal((await kept()).mediaAutoLoad, 'never');
      assert.equal((await kept()).mediaAutoLoadProfiles, false);
      await app.press('Never in messages', 'radio');
      assert.equal((await kept()).mediaAutoLoad, 'never');
      assert.equal((await kept()).mediaAutoLoadProfiles, undefined);
    }
  );
} finally {
  await browser.close();
}
assert.deepEqual(failed, []);
