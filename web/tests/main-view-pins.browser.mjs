// The pinned messages beside a room, in the whole app on the mock backend:
// their order, opening and unpinning them, what others pin meanwhile, a
// refusal, a user who may not pin, and the page on a phone.
import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';
import { BesideList, lit } from './support/besideList.mjs';
import { apart, pressTwice } from './support/pressTwice.mjs';

const HARBOR = '!harbor:example.org';
const NOTICES = '!notices:example.org';
const TRAIL = '!trail:example.org';
const harbor = `/home/${HARBOR}`;
const PIER = 'See you at the pier';

await mainViewSuite((define) => {
  const check = (name, options, run) =>
    define(name, options, (view) => run(view, new BesideList(view, 'Pinned Messages')));
  const pin = (view, roomId, ...ids) => view.world('change', roomId, {}, { pinnedEventIds: ids });

  check('the one pinned last comes first, and is opened', { at: harbor }, async (view, list) => {
    const { page } = view;
    await view.message(PIER).waitFor();
    await pin(view, HARBOR, '$survey', '$tides');
    await eventually(() => list.toggle.innerText(), '2');
    await list.toggle.click();
    await list.lists('$tides', '$survey');
    await lit(view, 'Pinned Messages');
    assert.equal(await list.hasFocus(), true);
    await list.row('$survey').getByText('The dock survey is back').click();
    await view.sees(view.message('The dock survey is back'));
    await list.marks('$survey');
    assert.match(page.url(), /%24survey\/?\?beside=pins$/);
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('Enter');
    await list.marks('$tides');
    await page.keyboard.press('Escape');
    await list.gone();
    await view.ready();
    await lit(view, 'Members');
    // Everything came with the list.
    assert.deepEqual(await view.asked('event.item'), []);
  });

  check('one is unpinned at once, and the list stays', { at: harbor }, async (view, list) => {
    await view.message(PIER).waitFor();
    await pin(view, HARBOR, '$survey', '$planks', '$tides');
    await list.toggle.click();
    await list.lists('$tides', '$planks', '$survey');
    // The homeserver takes its time.
    await view.world('hold', 'room.setPinned');
    await list.row('$planks').getByRole('button', { name: 'Unpin the message of' }).click();
    await list.lists('$tides', '$survey');
    await list.toggle.and(view.button('Pinned messages, 2')).waitFor();
    await view.world('release', 'room.setPinned');
    await view.askedFor('room.setPinned', { roomId: HARBOR, eventId: '$planks', pinned: false });
    assert.equal(await list.column.isVisible(), true, 'the list stays');
    await list.marks(undefined);
    // The keyboard is still in it, also once the last row is gone.
    assert.equal(await list.hasFocus(), true);
    await apart(view.page);
    await list.row('$tides').getByRole('button', { name: 'Unpin' }).focus();
    await view.page.keyboard.press('Enter');
    await list.lists('$survey');
    await list.focuses('$survey');
    await apart(view.page);
    await list.row('$survey').getByRole('button', { name: 'Unpin' }).click();
    await list.text('No pinned messages').waitFor();
    assert.equal(await list.hasFocus(), true);
    await view.page.keyboard.press('Escape');
    await list.gone();
  });

  check('a refusal is said above the rows, and tried again', { at: harbor }, async (view, list) => {
    const { page } = view;
    const words = 'The message was not unpinned: Forbidden.';
    await view.message(PIER).waitFor();
    await pin(view, HARBOR, '$survey', '$tides');
    await list.toggle.click();
    await list.lists('$tides', '$survey');
    await view.world('hold', 'room.setPinned');
    await view.world('refuse', 'room.setPinned', 'Forbidden');
    await list.row('$survey').getByRole('button', { name: 'Unpin' }).click();
    await list.lists('$tides');
    await view.world('release', 'room.setPinned');
    await list.text(words).waitFor();
    // It is back, and is told of here only.
    await list.lists('$tides', '$survey');
    assert.equal(await page.getByText(/not unpin/i).count(), 1);
    // Refused once more, and then taken.
    await list.button('Retry').click();
    await eventually(async () => (await view.asked('room.setPinned')).length, 2);
    await list.text(words).waitFor();
    await list.lists('$tides', '$survey');
    await view.world('allow', 'room.setPinned');
    await list.button('Retry').focus();
    await page.keyboard.press('Enter');
    await list.lists('$tides');
    await list.text(words).waitFor({ state: 'detached' });
    assert.equal(await list.hasFocus(), true);
  });

  check(
    'a refusal that comes before the list without the message is said',
    { at: harbor },
    async (view, list) => {
      const words = 'The message was not unpinned: Forbidden.';
      await view.message(PIER).waitFor();
      await pin(view, HARBOR, '$survey', '$tides');
      await list.toggle.click();
      await list.lists('$tides', '$survey');
      await view.world('refuse', 'room.setPinned', 'Forbidden');
      await list.row('$survey').getByRole('button', { name: 'Unpin' }).click();
      await list.text(words).waitFor();
      // The list from before the refusal comes only now, and then the right one.
      await pin(view, HARBOR, '$tides');
      await list.lists('$tides');
      await pin(view, HARBOR, '$survey', '$tides');
      await list.lists('$tides', '$survey');
      await list.text(words).waitFor();
      // Once somebody unpins it later there is nothing more to say.
      await view.page.waitForTimeout(5_500);
      await list.text(words).waitFor();
      await pin(view, HARBOR, '$tides');
      await list.text(words).waitFor({ state: 'detached' });
      await list.lists('$tides');
    }
  );

  check('a refusal is over once the message is pinned anew', { at: harbor }, async (view, list) => {
    const words = 'The message was not unpinned: Forbidden.';
    await view.message(PIER).waitFor();
    await pin(view, HARBOR, '$survey', '$tides');
    await list.toggle.click();
    await list.lists('$tides', '$survey');
    await view.world('refuse', 'room.setPinned', 'Forbidden');
    await list.row('$survey').getByRole('button', { name: 'Unpin' }).click();
    await list.text(words).waitFor();
    // Somebody else unpins it right after that, and pins it again later.
    await pin(view, HARBOR, '$tides');
    await list.lists('$tides');
    await list.text(words).waitFor({ state: 'detached' });
    await view.page.waitForTimeout(5_500);
    await pin(view, HARBOR, '$survey', '$tides');
    await list.lists('$tides', '$survey');
    await view.page.waitForTimeout(500);
    assert.equal(await list.text(words).count(), 0);
    assert.equal(await list.button('Retry').count(), 0);
  });

  check(
    'a refusal is said in the room once the list is closed',
    { at: harbor },
    async (view, list) => {
      const { page } = view;
      await view.message(PIER).waitFor();
      await pin(view, HARBOR, '$survey', '$tides');
      await list.toggle.click();
      await list.lists('$tides', '$survey');
      await view.world('hold', 'room.setPinned');
      await view.world('refuse', 'room.setPinned');
      await list.row('$survey').getByRole('button', { name: 'Unpin' }).click();
      await list.lists('$tides');
      await page.keyboard.press('Escape');
      await list.gone();
      await view.world('release', 'room.setPinned');
      await page.getByText('The message was not unpinned: Not now.').waitFor();
      await list.toggle.click();
      await list.lists('$tides', '$survey');
      assert.equal(await list.column.getByText(/not unpinned/).count(), 0);
    }
  );

  check(
    'what others pin and unpin moves nothing that is read',
    { at: `/home/${TRAIL}` },
    async (view, list) => {
      const { page } = view;
      await view.message('Trail note 260').waitFor();
      const ids = Array.from({ length: 24 }, (_, index) => `$note-${index + 210}`);
      await pin(view, TRAIL, ...ids);
      await list.toggle.click();
      await eventually(async () => (await list.ids()).length, 24);
      await list.text('Trail note 233').waitFor();
      await list.scroll(500);
      const place = await list.top('$note-222');
      await list.watch();
      const stands = async (what) => {
        await page.waitForTimeout(100);
        const now = await list.top('$note-222');
        assert.ok(Math.abs(now - place) <= 1, `${what}: ${place} -> ${now}`);
      };
      await pin(view, TRAIL, ...ids, '$note-240');
      await eventually(async () => (await list.ids())[0], '$note-240');
      await stands('one more on top');
      await pin(view, TRAIL, ...ids.filter((id) => id !== '$note-230'), '$note-240');
      await list.row('$note-230').waitFor({ state: 'detached' });
      await stands('one above it gone');
      // The connection drops, and what is pinned is told again.
      await view.world('interrupt', TRAIL);
      await stands('interrupted');
      await view.world('resume', TRAIL);
      await stands('resumed');
      await list.neverFewerThan(23);
      // At the top, a new one is seen as it comes.
      await list.scroller.evaluate((one) => one.scrollTo({ top: 0 }));
      await pin(view, TRAIL, ...ids, '$note-241');
      await view.sees(list.text('Trail note 241'));
    }
  );

  check('one that cannot be read says so', { at: harbor }, async (view, list) => {
    await view.message(PIER).waitFor();
    await pin(view, HARBOR, '$gone', '$tides');
    await list.toggle.click();
    await list.lists('$tides', '$gone');
    await list.row('$gone').getByText('This message could not be loaded.').waitFor();
    assert.equal((await view.asked('event.item')).length, 1);
    await list.row('$gone').getByRole('button', { name: 'Unpin' }).click();
    await list.lists('$tides');
  });

  check('nothing pinned says how to pin', { at: harbor }, async (view, list) => {
    await view.message(PIER).waitFor();
    await list.toggle.click();
    await list.text('No pinned messages').waitFor();
    await list.text('Pin a message from its menu.').waitFor();
    await pin(view, HARBOR, '$tides');
    await list.lists('$tides');
    assert.equal(await list.column.getByText('No pinned messages').count(), 0);
    // With the pointer still on the button, and things going on in the room.
    await view.world('push', HARBOR, { id: '$now', sender: '@ada:example.org', text: 'Ahoy' });
    await view.message('Ahoy').waitFor();
    assert.equal(await list.hasFocus(), true);
    await view.page.keyboard.press('Escape');
    await list.gone();
    await view.ready();
  });

  check('a press counts before the one before it is drawn', { at: harbor }, async (view, list) => {
    await view.message(PIER).waitFor();
    const twice = () =>
      list.toggle.evaluate((button) => {
        button.click();
        button.focus();
        button.click();
        return !!document.activeElement.closest('[data-testid="beside"]');
      });
    await twice();
    await view.page.waitForTimeout(300);
    await list.gone();
    await lit(view, 'Members');
    await list.toggle.click();
    await list.text('No pinned messages').waitFor();
    assert.equal(await twice(), true, 'the keyboard is in the list at once');
    await view.page.waitForTimeout(300);
    await lit(view, 'Pinned Messages');
    assert.equal(await list.column.isVisible(), true);
    assert.equal(await list.hasFocus(), true, 'the keyboard is in the list again');
    await view.page.keyboard.press('Escape');
    await list.gone();
    await view.ready();
  });

  check('the keyboard is there as soon as the list is', { at: harbor }, async (view, list) => {
    await view.message(PIER).waitFor();
    // What has the focus right after the page changed, before it is painted.
    await view.page.evaluate(() => {
      const column = () => document.querySelector('[data-testid="beside"]');
      let was = false;
      window.focusSeen = [];
      new MutationObserver(() => {
        const is = !!column();
        if (is === was) return;
        was = is;
        const { activeElement } = document;
        if (is) window.focusSeen.push(column().contains(activeElement) ? 'list' : 'elsewhere');
        else window.focusSeen.push(activeElement.isContentEditable ? 'message box' : 'elsewhere');
      }).observe(document.body, { childList: true, subtree: true });
    });
    const seen = () => view.page.evaluate(() => window.focusSeen);
    await list.toggle.click();
    await eventually(seen, ['list']);
    await view.page.keyboard.press('Escape');
    await eventually(seen, ['list', 'message box']);
  });

  check('who may not pin sees no way to', { at: `/home/${NOTICES}` }, async (view, list) => {
    await view.message('Gates close at six').waitFor();
    await list.toggle.click();
    await list.text('No pinned messages').waitFor();
    assert.equal(await list.column.getByText('Pin a message from its menu.').count(), 0);
    await pin(view, NOTICES, '$notice');
    await list.lists('$notice');
    assert.equal(await list.column.getByRole('button', { name: 'Unpin' }).count(), 0);
  });

  // eslint-disable-next-line no-restricted-syntax
  for (const { where, width, height } of [
    { where: 'a very short window', width: 1280, height: 260 },
    { where: 'a phone on its side', width: 740, height: 300 },
  ]) {
    const viewport = { width, height };
    check(`${where} shows what there is to read`, { screen: { viewport } }, async (view, list) => {
      const { page } = view;
      const words = ['$survey', '$planks', '$tides'];
      await view.openRoom('Harbor Plans');
      if (width > 1000) await list.toggle.click();
      else {
        await view.button('More options').first().click();
        await page.getByTestId('room-menu-pinned').click();
      }
      await view.sees(list.text('No pinned messages'));
      await pin(view, HARBOR, ...words);
      await view.sees(list.row('$tides').getByText('High tide is at noon'));
      await view.sees(list.column.getByRole('heading', { name: 'Pinned Messages' }));
      const close = list.button('Close').or(list.button('Back'));
      await view.sees(close);
      // The refusal stands above the messages, and both can be reached.
      await view.world('refuse', 'room.setPinned');
      await apart(page);
      await list.row('$tides').getByRole('button', { name: 'Unpin' }).click();
      await view.sees(list.text('The message was not unpinned: Not now.'));
      await view.sees(list.button('Retry'));
      for (let i = 0; i < words.length; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await page.keyboard.press('ArrowDown');
      }
      await list.focuses('$survey');
      await view.sees(list.row('$survey').getByText('The dock survey is back'));
      await view.sees(close);
      await close.click();
      await list.gone();
    });
  }

  check('on a phone they are a page', { phone: true }, async (view, list) => {
    const { page } = view;
    await pin(view, HARBOR, '$survey', '$tides');
    await view.row('Harbor Plans').tap();
    await view.sees(view.message(PIER));
    await view.button('More options').tap();
    await page.getByTestId('room-menu-pinned').tap();
    await list.lists('$tides', '$survey');
    await view.sees(list.text('The dock survey is back'));
    await list.row('$survey').getByRole('button', { name: 'Go to the message of Ada Quill' }).tap();
    await view.sees(view.message('The dock survey is back'));
    assert.equal(await list.column.isVisible(), false);
    await page.goBack();
    await view.sees(list.text('The dock survey is back'));
    await list.marks('$survey');
    await page.goBack();
    await list.gone();
    await view.sees(view.message(PIER));
  });

  check('a double press unpins one, and not the next', { at: harbor }, async (view, list) => {
    const { page } = view;
    await view.message(PIER).waitFor();
    await pin(view, HARBOR, '$survey', '$planks', '$tides');
    await list.toggle.click();
    await list.lists('$tides', '$planks', '$survey');
    const unpin = (id) => list.row(id).getByRole('button', { name: 'Unpin the message of' });
    await pressTwice(page, unpin('$tides'));
    await list.lists('$planks', '$survey');
    await pressTwice(page, unpin('$planks'), { still: ['button', 'Pinned messages, 1'] });
    await list.lists('$survey');
    assert.equal((await view.asked('room.setPinned')).length, 2);
  });
});
