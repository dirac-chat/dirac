// What one reads stays under the eye as the window changes its size, and as
// messages above, in and below the view change.

import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';
import { message, picture, pictureContent } from './support/mediaFiles.mjs';
import {
  ADA,
  BRAM,
  LAYOUTS,
  long,
  ME,
  readTrail,
  restingRows,
  stayed,
  thumbsUp,
  TRAIL,
  words,
} from './support/timeline.mjs';
import { fingerOn } from './support/touch.mjs';

const receipts = [{ userId: BRAM, ts: 1 }];

await mainViewSuite((check) => {
  LAYOUTS.forEach(([on, screen]) => {
    check(`the first message stays first at every size${on}`, { screen }, async (view) => {
      // Some whose height goes with the width.
      for (const number of [215, 222, 230, 238]) {
        await view.world('patch', TRAIL, `$note-${number}`, { body: words(long(30)) });
      }
      const [cut, first] = await readTrail(view, 20);
      const sizes = [
        [1920, 1000],
        [1024, 700],
        [800, 420],
        [1280, 800],
      ];
      for (const [width, height] of sizes) {
        await view.page.setViewportSize({ width, height });
        const now = (await restingRows(view)).find(({ id }) => id === first.id);
        assert.ok(now && Math.abs(now.top - first.top) <= 1, `${width} by ${height}, ${cut.id}`);
      }
      await view.button('Members').click();
      await stayed(view, [first], 'the members beside it');
      await view.button('Members').click();
      await stayed(view, [first], 'and gone again');
    });

    check(`the newest message stays in sight at every size${on}`, { screen }, async (view) => {
      await view.openRoom('Trail Notes');
      const newest = view.message('Trail note 260');
      await view.sees(newest);
      const before = await restingRows(view);
      const sizes = [
        [1280, 420],
        [900, 700],
        [1920, 1000],
        [1280, 800],
      ];
      for (const [width, height] of sizes) {
        await view.page.setViewportSize({ width, height });
        await restingRows(view);
        await view.sees(newest, `${width} by ${height}`);
        assert.equal(await view.button('Jump to Latest').count(), 0);
      }
      assert.deepEqual(await restingRows(view), before);
    });

    check(`what changes out of view moves nothing in it${on}`, { screen }, async (view) => {
      const before = await readTrail(view, 20);
      const number = (row) => Number(row.id.slice(6));
      const above = number(before[0]) - 3;
      const below = number(before.at(-1)) + 3;
      for (const [where, there] of [
        ['above', above],
        ['below', below],
      ]) {
        const id = `$note-${there}`;
        const steps = [
          ['a reaction', thumbsUp],
          ['a reader', { receipts }],
          ['an edit', { body: words(long(30)), edited: true }],
          ['a deletion', { body: { t: 'redacted' }, reactions: [] }],
        ];
        for (const [what, fields] of steps) {
          await view.world('patch', TRAIL, id, fields);
          await stayed(view, before, `${what} ${where}`);
        }
      }
      for (let count = 0; count < 25; count += 1) {
        await view.world('push', TRAIL, { id: `$more-${count}`, sender: ADA, text: 'More' });
      }
      await stayed(view, before, 'new messages');
      await view.button('Jump to Latest').waitFor();
    });

    check(`what changes in view leaves what is above in place${on}`, { screen }, async (view) => {
      const before = await readTrail(view, 20);
      const middle = Math.floor(before.length / 2);
      const above = before.slice(0, middle + 1);
      const { id } = before[middle];
      for (const [what, fields] of [
        ['a reaction', thumbsUp],
        ['a longer edit', { body: words(long(30)), edited: true }],
        ['a shorter edit', { body: words('Short'), edited: true }],
      ]) {
        await view.world('patch', TRAIL, id, fields);
        await stayed(view, above, what);
      }
      await view.world('remove', TRAIL, id);
      await stayed(view, before.slice(0, middle), 'gone');
    });

    check(
      `pictures that come late move nothing${on}`,
      { screen, pictures: { late: picture(300, 200), bare: picture(300, 200) } },
      async (view) => {
        // One tells its size, one does not.
        const { body } = message('late', pictureContent('late', { w: 300, h: 200 }));
        const bare = message('bare', pictureContent('bare', {}));
        const { pictures } = view;
        view.pictures = {};
        await view.world('patch', TRAIL, '$note-228', { body });
        await view.world('patch', TRAIL, '$note-254', { body: bare.body });
        const before = await readTrail(view, 20);
        view.pictures = pictures;
        await view.world('interrupt', TRAIL);
        await view.world('resume', TRAIL);
        await stayed(view, before, 'as they come');
      }
    );
  });

  check(
    'what one reads stays in place as the page is zoomed',
    { chromium: 'another zoom' },
    async (view) => {
      const before = await readTrail(view, 20);
      const zoom = await view.context.newCDPSession(view.page);
      for (const times of [1.25, 2, 1]) {
        await zoom.send('Emulation.setDeviceMetricsOverride', {
          width: Math.round(1280 / times),
          height: Math.round(800 / times),
          deviceScaleFactor: times,
          mobile: false,
        });
        const [first] = await restingRows(view);
        assert.equal(first.id, before[0].id, `${times} times`);
        await stayed(view, before, `${times} times`);
      }
    }
  );

  check('the keyboard of a phone covers nothing one reads', { phone: true }, async (view) => {
    const size = view.page.viewportSize();
    const keyboard = async (open) => {
      await view.page.setViewportSize({ ...size, height: size.height - (open ? 340 : 0) });
      return restingRows(view);
    };
    await view.row('Trail Notes').tap();
    await view.sees(view.message('Trail note 260'));
    const atEnd = await restingRows(view);
    await keyboard(true);
    await view.sees(view.message('Trail note 260'), 'above the keyboard');
    // One more comes while one writes.
    await view.world('push', TRAIL, { id: '$more', sender: ADA, text: 'One more' });
    await view.sees(view.message('One more'));
    await view.world('remove', TRAIL, '$more');
    await keyboard(false);
    await stayed(view, atEnd, 'at the end again');

    // Further up.
    const touch = await fingerOn(view.page);
    const { width } = size;
    await touch('touchStart', [width / 2, 250]);
    for (let y = 260; y <= 600; y += 20) await touch('touchMove', [width / 2, y]);
    await view.page.waitForTimeout(100);
    // Messages come under the finger.
    const under = await restingRows(view);
    for (let count = 0; count < 5; count += 1) {
      await view.world('push', TRAIL, { id: `$under-${count}`, sender: ADA, text: 'Under it' });
    }
    await stayed(view, under, 'under the finger');
    await touch('touchEnd');
    const before = await restingRows(view);
    const [, first] = before;
    await keyboard(true);
    await stayed(view, [first], 'the keyboard comes');
    await keyboard(false);
    await stayed(view, before, 'and goes');
    await view.page.setViewportSize({ width: size.height, height: size.width });
    await stayed(view, [first], 'turned');
    await view.page.setViewportSize(size);
    await stayed(view, before, 'and back');
  });

  check('a selection and a menu stay as messages come and go', {}, async (view) => {
    const before = await readTrail(view, 20);
    const [one, , two] = before.slice(2);
    const row = (id) => view.timeline.locator(`[data-message-id="${id}"]`);
    await view.page.evaluate(
      ([from, to]) => {
        const find = (id) => document.querySelector(`[data-message-id="${CSS.escape(id)}"]`);
        window.getSelection().setBaseAndExtent(find(from), 0, find(to), find(to).childNodes.length);
      },
      [one.id, two.id]
    );
    const selected = () => view.page.evaluate(() => window.getSelection().toString());
    const text = await selected();
    assert.ok(text.includes('Trail note'));
    const change = async (round) => {
      await view.world('push', TRAIL, { id: `$new-${round}`, sender: ADA, text: 'New' });
      await view.world('patch', TRAIL, before.at(-1).id, thumbsUp);
      await view.world('interrupt', TRAIL);
      await view.world('resume', TRAIL);
    };
    await change(1);
    await stayed(view, before, 'selected');
    assert.equal(await selected(), text);

    // On what is selected, a right click opens the browser's own menu.
    await view.page.evaluate(() => window.getSelection().removeAllRanges());
    // At the place itself: a click on the row could scroll to it first.
    const { x, y } = await row(two.id).boundingBox();
    await view.page.mouse.click(x + 300, y + 20, { button: 'right' });
    const copy = view.over.getByRole('button', { name: 'Copy Text', exact: true });
    const at = await view.atRest(copy);
    await change(2);
    await stayed(view, before, 'with a menu open');
    assert.deepEqual(await view.atRest(copy), at);
  });

  check('a thread keeps what one reads in place, too', {}, async (view) => {
    const replies = Array.from({ length: 90 }, (_, index) => ({
      id: `$reply-${index + 1}`,
      sender: index % 2 ? ME : ADA,
      text: `Reply ${index + 1}`,
      threadRoot: '$note-250',
    }));
    await view.world('push', TRAIL, ...replies);
    await view.page.evaluate((hash) => {
      window.location.hash = hash;
    }, `/home/${TRAIL}?thread=$note-250`);
    await view.sees(view.message('Reply 90'));
    await view.wheel(-900);
    const before = await restingRows(view);
    const above = `$reply-${Number(before[0].id.slice(7)) - 2}`;
    await view.world('patch', TRAIL, above, { body: words(long(30)) });
    await view.world('push', TRAIL, { ...replies[0], id: '$late', text: 'A late reply' });
    await stayed(view, before, 'above and below');
    await view.button('Jump to Latest').click();
    await view.sees(view.message('A late reply'));
    await eventually(async () => (await view.asked('timeline.markRead')).at(-1)?.upTo, '$late');
  });
});
