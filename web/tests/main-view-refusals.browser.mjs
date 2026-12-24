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

/** Rooms without a message box, and what stands in its place. */
const BOXLESS = [
  {
    where: 'nobody may write',
    details: {
      ownPowerLevel: 0,
      powerLevels: { users: {}, users_default: 0, events_default: 50 },
    },
    inItsPlace: 'You do not have permission to post in this room',
  },
  {
    where: 'the room has moved',
    summary: { tombstoned: true },
    inItsPlace: 'This room has been replaced and is no longer active.',
  },
];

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

  for (const { where, summary = {}, details = {}, inItsPlace } of BOXLESS) {
    check(`it is told where ${where}, and in no other room`, { at }, async (view) => {
      const { page } = view;
      const notice = page.getByText(NOT_FOUND, { exact: true });
      await view.hear(TIDES);
      await view.world('change', HARBOR, summary, details);
      await page.getByText(inItsPlace).waitFor();
      assert.equal(await view.composer.count(), 0);
      await page.evaluate((hash) => {
        window.location.hash = hash;
      }, `${at}/$gone`);
      await view.sees(notice.first());
      await view.saidOnce(NOT_FOUND);
      await view.openRoom('Trail Notes');
      await view.composer.waitFor();
      assert.equal(await notice.count(), 0);
      // It has been seen: its time goes by meanwhile, and it does not come back.
      await page.waitForTimeout(4200);
      await view.openRoom('Harbor Plans');
      await page.getByText(inItsPlace).waitFor();
      await page.waitForTimeout(300);
      assert.equal(await notice.count(), 0);
    });
  }

  for (const { where, summary = {}, details = {}, inItsPlace } of BOXLESS) {
    check(`a download is seen and stopped where ${where}`, { at }, async (view) => {
      const { page } = view;
      const stopped = [];
      page.on('requestfailed', (request) => {
        if (request.url().includes('/slow')) stopped.push(request.url());
      });
      // It takes as long as the check does.
      await page.route('**/media/download/**/slow*', () => undefined);
      await view.message(TIDES).waitFor();
      const file = {
        msgtype: 'm.file',
        body: 'Tides.pdf',
        url: 'mxc://example.org/slow',
        info: {},
      };
      await view.world('push', HARBOR, {
        id: '$file',
        sender: ADA,
        body: { t: 'message', eventType: 'm.room.message', content: file },
      });
      await view.world('change', HARBOR, summary, details);
      await page.getByText(inItsPlace).waitFor();
      const row = page.locator('[data-message-id="$file"]');
      await row.getByRole('button', { name: 'Download', exact: true }).click();
      const bar = page.getByText('Downloading Tides.pdf');
      await view.sees(bar);
      // It goes on in the next room, where it has one bar as well.
      await view.openRoom('Trail Notes');
      await view.composer.waitFor();
      await view.sees(bar);
      assert.equal(await bar.count(), 1);
      await view.openRoom('Harbor Plans');
      await page.getByText(inItsPlace).waitFor();
      await view.sees(bar);
      assert.deepEqual(stopped, []);
      await view.button('Cancel download').click();
      await bar.waitFor({ state: 'detached' });
      await eventually(() => stopped.length, 1);
    });
  }

  check('one that comes after the room was left waits there', { at }, async (view) => {
    const { page } = view;
    const words = `Your reaction was not sent: ${REASON}`;
    const notice = page.getByText(words);
    await view.hear(TIDES);
    await view.world('hold', 'timeline.react');
    await view.press(TIDES, 'React with joy');
    await view.openRoom('Trail Notes');
    await eventually(() => view.title.innerText(), 'Trail Notes');
    await view.world('refuse', 'timeline.react', REASON);
    await view.world('release', 'timeline.react');
    // Longer than a notice that is seen stays.
    await page.waitForTimeout(4500);
    assert.equal(await notice.count(), 0);
    await view.openRoom('Harbor Plans');
    await view.saidOnce(words);
    await notice.waitFor({ state: 'detached' });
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
