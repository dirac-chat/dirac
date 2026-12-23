// What a person is told when an act on a message fails, in the whole app on
// the mock backend: a notice above the message box says what was not done and
// why, a screen reader says it once, and the same act can be tried again.
// Votes and the end of a poll are in `main-view-polls`.

import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';

const HARBOR = '!harbor:example.org';
const ADA = '@ada:example.org';
const BRAM = '@bram:example.org';
const at = `/home/${HARBOR}`;

const TIDES = 'High tide is at noon';
const REASON = 'The homeserver cannot be reached.';
const NOT_FOUND = 'The message could not be found.';

await mainViewSuite((check) => {
  check('a reaction not given or not taken back says which, and why', { at }, async (view) => {
    const { timeline } = view;
    await view.hear(TIDES);
    await view.world('refuse', 'timeline.react', REASON);
    await view.press(TIDES, 'React with joy');
    await view.saidOnce(`Your reaction was not sent: ${REASON}`);
    assert.equal(await timeline.getByRole('button', { name: /^😂/ }).count(), 0);

    await view.world('allow', 'timeline.react');
    await view.press(TIDES, 'React with joy');
    const joy = timeline.getByRole('button', { name: '😂 1', exact: true });
    await joy.waitFor();
    await view.world('refuse', 'timeline.react', REASON);
    await joy.click();
    await view.saidOnce(`Your reaction was not taken back: ${REASON}`);
    assert.equal(await joy.count(), 1, 'it is still given');
  });

  check('a pin not set or not taken off says so, in their list too', { at }, async (view) => {
    const { page } = view;
    await view.hear(TIDES);
    await view.world('refuse', 'room.setPinned', REASON);
    await view.act(TIDES, 'Pin Message');
    await view.saidOnce(`The message was not pinned: ${REASON}`);
    await view.world('allow', 'room.setPinned');
    await view.act(TIDES, 'Pin Message');
    await eventually(async () => (await view.asked('room.setPinned')).length, 2);
    await view.world('refuse', 'room.setPinned', 'Not now');
    await view.act(TIDES, 'Unpin Message');
    await view.saidOnce('The message was not unpinned: Not now.');

    await view.world('refuse', 'room.setPinned', REASON);
    await view.button('Pinned messages, 1').click();
    const pins = page.getByRole('complementary', { name: 'Pinned Messages' });
    await pins.getByRole('button', { name: /^Unpin / }).click();
    await view.saidOnce(`The message was not unpinned: ${REASON}`);
    await view.world('allow', 'room.setPinned');
    await pins.getByRole('button', { name: 'Retry', exact: true }).click();
    await pins.getByText(TIDES).waitFor({ state: 'detached' });
  });

  check('a link to a message that is gone says so and shows the newest', {}, async (view) => {
    const { page } = view;
    // From another page: the app that is open would answer first, and go on from there.
    const app = page.url().split('#')[0];
    await page.goto('about:blank');
    await page.goto(`${app}#${at}/$gone`);
    await page.getByText(NOT_FOUND, { exact: true }).waitFor();
    await view.sees(view.message('See you at the pier'));

    // A quote of a message that is gone.
    await view.world('push', HARBOR, {
      id: '$answer',
      sender: ADA,
      text: 'As I said then',
      inReplyTo: {
        eventId: '$lost',
        event: {
          t: 'ready',
          event: {
            eventId: '$lost',
            sender: BRAM,
            senderProfile: { userId: BRAM, displayName: 'Bram Tenfold' },
            ts: 0,
            body: {
              t: 'message',
              eventType: 'm.room.message',
              content: { msgtype: 'm.text', body: 'Long ago' },
            },
            local: false,
            failed: false,
          },
        },
      },
    });
    await page.getByText(NOT_FOUND).waitFor({ state: 'detached' });
    await view.button('Bram Tenfold Long ago').click();
    await page.getByText(NOT_FOUND, { exact: true }).waitFor();
    await view.sees(view.message('As I said then'));
  });

  check('a thread that does not open says why, and opens once it can', { at }, async (view) => {
    const { page, timeline } = view;
    await view.hear(TIDES);
    await view.world('refuseThreads', REASON);
    await view.act(TIDES, 'Reply in Thread');
    await view.ready();
    await page.keyboard.type('Noon it is');
    await page.keyboard.press('Enter');
    await page.getByText(`The thread could not be opened: ${REASON}`).waitFor();
    // It is tried again by itself, which is not told of again.
    await page.waitForTimeout(3000);
    await view.wasSaidOnce(`The thread could not be opened: ${REASON}`);
    await view.world('refuseThreads');
    await timeline.getByText('Noon it is').waitFor({ timeout: 30_000 });
  });

  check('what is not copied or not downloaded says so', { at }, async (view) => {
    const { page } = view;
    await view.hear(TIDES);
    await page.evaluate(() => {
      const refuse = async () => {
        throw new Error('denied');
      };
      navigator.clipboard.writeText = refuse;
      navigator.clipboard.write = refuse;
      document.execCommand = () => false;
    });
    await view.act(TIDES, 'Copy Text');
    await view.saidOnce('Could not copy the text of the message.');
    await view.act(TIDES, 'Copy Link');
    await view.saidOnce('Could not copy the link to the message.');

    const content = { msgtype: 'm.image', body: 'Dock.png', url: 'mxc:broken', info: {} };
    await view.world('push', HARBOR, {
      id: '$dock',
      sender: ADA,
      body: { t: 'message', eventType: 'm.room.message', content },
    });
    await page.locator('[data-message-id="$dock"]').click({ button: 'right' });
    await view.choose('Download Image');
    await page.getByText('the message names no file that can be downloaded').waitFor();
  });
});
