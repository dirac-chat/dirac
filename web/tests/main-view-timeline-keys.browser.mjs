// The timeline by keyboard alone and as a screen reader has it.

import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';
import { readTrail, rows, TRAIL } from './support/timeline.mjs';

await mainViewSuite((check) => {
  /** The message that has the focus, or what else does. */
  const focused = (view) =>
    view.page.evaluate(() => {
      const row = document.activeElement.closest('[data-item-id]');
      return row ? row.dataset.itemId : document.activeElement.tagName;
    });

  check('Page Up reads the whole history, and Tab goes on from there', {}, async (view) => {
    const { keyboard } = view.page;
    await view.openRoom('Trail Notes');
    await view.sees(view.message('Trail note 260'));
    // From the message box, Shift+Tab comes to the newest message.
    await view.composer.click();
    await eventually(async () => {
      await keyboard.press('Shift+Tab');
      return focused(view);
    }, '$note-260');
    await eventually(async () => {
      await keyboard.press('PageUp');
      return view.inSight(view.message('Trail note 1'));
    }, true);
    // The focus came along, to within a page or two, and is on a message.
    const near = async () => {
      assert.match(await focused(view), /^\$note-\d+$/);
      return Number((await focused(view)).slice(6)) < 60;
    };
    assert.ok(await near(), await focused(view));
    await keyboard.press('Tab');
    assert.ok(await near(), 'and Tab goes on from there');
    // And back down.
    await eventually(async () => {
      await keyboard.press('PageDown');
      return view.inSight(view.message('Trail note 260'));
    }, true);
  });

  check('the focus goes to the next message when its own is deleted', {}, async (view) => {
    const before = await readTrail(view, 30);
    const [, , { id }, { id: next }] = before;
    await view.timeline.locator(`[data-item-id="${id}"]`).focus();
    await view.world('remove', TRAIL, id);
    await eventually(() => focused(view), next);
    assert.equal((await rows(view))[1].id, before[1].id, 'nothing scrolled');
  });
});
