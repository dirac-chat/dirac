// What counts as read: only what was on the screen, in a window in use, with
// nothing over it; and that a read is not lost when it does not go through.

import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';
import { ADA, restingRows, TRAIL } from './support/timeline.mjs';

const note = (id, text) => ({ id, sender: ADA, text });

/** Up to where each read of the long room went, in order. */
const reads = async (view) =>
  (await view.asked('timeline.markRead'))
    .filter(({ roomId }) => roomId === TRAIL)
    .map(({ upTo }) => upTo);

/** Longer than a message has to be seen to count as read. */
const wait = (view) => view.page.waitForTimeout(1500);

/** The long room, open and read. */
const openTrail = async (view) => {
  await view.openRoom('Trail Notes');
  await view.sees(view.message('Trail note 260'));
  await eventually(async () => (await reads(view)).at(-1), '$note-260');
};

const comes = async (view, id, text) => {
  await view.world('push', TRAIL, note(id, text));
  await view.world('unread', TRAIL, { messages: 1 });
};

await mainViewSuite((check) => {
  check('what comes under a dialog is read once that closes', {}, async (view) => {
    await openTrail(view);
    await view.page.keyboard.press('Control+k');
    await view.over.getByRole('textbox').first().waitFor();
    await comes(view, '$covered', 'Under a dialog');
    await wait(view);
    assert.deepEqual(await reads(view), ['$note-260']);
    await view.page.keyboard.press('Escape');
    await eventually(() => reads(view), ['$note-260', '$covered']);
  });

  check('what comes in a window not in use is read on the return', {}, async (view) => {
    await openTrail(view);
    await view.inUse(false);
    await comes(view, '$away', 'While away');
    await view.sees(view.message('While away'));
    await wait(view);
    assert.deepEqual(await reads(view), ['$note-260']);
    await view.sees(view.message('New Messages'), 'the line above what came');
    await view.inUse(true);
    await eventually(() => reads(view), ['$note-260', '$away']);
    await view.sees(view.message('New Messages'), 'and still when it is read');
  });

  check('what comes below what one reads is read once it was seen', {}, async (view) => {
    await openTrail(view);
    await view.wheel(-1500);
    await restingRows(view);
    await comes(view, '$below', 'Below the view');
    await wait(view);
    assert.deepEqual(await reads(view), ['$note-260']);
    await view.wheel(3000);
    await view.sees(view.message('Below the view'));
    await eventually(() => reads(view), ['$note-260', '$below']);
  });

  check('a room left halfway through what is new opens there again', {}, async (view) => {
    await view.world('unread', TRAIL, { messages: 30 });
    await view.world('change', TRAIL, {}, { fullyReadEventId: '$note-230' });
    await view.openRoom('Trail Notes 30 unread messages');
    await view.sees(view.message('New Messages'));
    const before = await restingRows(view);
    await view.wheel(700);
    await view.sees(view.message('Trail note 245'));
    await wait(view);
    await view.openRoom('Harbor Plans');
    await view.sees(view.message('See you at the pier'));
    assert.deepEqual(await reads(view), []);
    await view.openRoom('Trail Notes 30 unread messages');
    await view.sees(view.message('New Messages'));
    assert.deepEqual(await restingRows(view), before);
  });

  check('a read that fails is tried again, for the newest seen', {}, async (view) => {
    await openTrail(view);
    await view.world('refuse', 'timeline.markRead', 'It is away', 'network');
    await comes(view, '$one', 'One more');
    await eventually(async () => (await reads(view)).at(-1), '$one');
    await comes(view, '$two', 'And another');
    await view.sees(view.message('And another'));
    await view.world('allow', 'timeline.markRead');
    await eventually(async () => (await reads(view)).at(-1), '$two');
    await view.link('Trail Notes').waitFor();
  });
});
