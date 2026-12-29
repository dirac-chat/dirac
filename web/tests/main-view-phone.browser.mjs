// The main view at phone width, worked with a finger, in the whole app on the
// mock backend: going between the room list and a room, a message's menu on a
// long press, replying with a swipe, editing in the message box, and the
// sheets that take the place of the menus and columns of a wide window.
import assert from 'node:assert/strict';
import { eventually, LINE_END, mainViewSuite } from './support/mainView.mjs';
import { fingerOn, swipeAlong } from './support/touch.mjs';

const GARDEN = '!garden:example.org';
const HARBOR = '!harbor:example.org';
const TRAIL = '!trail:example.org';
const PIER = 'See you at the pier';
const TIDES = 'High tide is at noon';
const live = { roomId: HARBOR, focus: { t: 'live' }, showHidden: false };

/** One finger on the screen, and the sheet that comes up from below. */
class Finger {
  constructor(view, touch) {
    this.view = view;
    this.page = view.page;
    /** Puts the finger down, moves it or lifts it. */
    this.touch = touch;
    this.sheet = view.page.getByRole('dialog');
  }

  static async on(view) {
    return new Finger(view, await fingerOn(view.page));
  }

  /** Moves from one point to another in a fifth of a second. */
  async swipe([fromX, fromY], [toX, toY]) {
    const points = Array.from({ length: 11 }, (_, step) => [
      fromX + ((toX - fromX) * step) / 10,
      fromY + ((toY - fromY) * step) / 10,
    ]);
    await swipeAlong(this.page, this.touch, points);
  }

  /** Rests on a message until its menu is there. */
  async hold(text) {
    const message = this.view.message(text).last();
    await this.still(message);
    const box = await message.boundingBox();
    await this.touch('touchStart', [box.x + 20, box.y + box.height / 2]);
    await this.sheet.getByRole('button', { name: 'Copy Text' }).waitFor();
    await this.touch('touchEnd');
    await this.settled();
  }

  /** Waits until an element is in sight and no longer moves. */
  async still(locator) {
    await this.view.sees(locator);
    let last;
    await eventually(
      async () => {
        const box = JSON.stringify(await locator.boundingBox());
        const same = box === last;
        last = box;
        await this.page.waitForTimeout(40);
        return same;
      },
      true,
      'it stands still'
    );
  }

  /** Waits until the sheet has come up. */
  async settled() {
    await this.still(this.sheet.getByRole('button').first());
  }

  /** Taps a button of the sheet. */
  async pick(name) {
    await this.settled();
    await this.sheet.getByRole('button', { name, exact: true }).tap();
  }

  async gone() {
    await this.sheet.waitFor({ state: 'detached' });
  }

  /** The buttons of the sheet, from top to bottom. */
  async offered() {
    const buttons = await this.sheet.getByRole('button').all();
    return Promise.all(
      buttons.map(async (one) => (await one.getAttribute('aria-label')) ?? (await one.innerText()))
    );
  }

  /** Each row of the menu is as high as a finger; the reactions above them are smaller. */
  async rowsFitFinger() {
    const rows = await this.sheet.getByRole('button', { name: /^(?!React with)/ }).all();
    const boxes = await Promise.all(rows.map((row) => row.boundingBox()));
    const heights = new Set(boxes.map(({ height }) => Math.round(height)));
    assert.deepEqual([...heights], [48], 'the heights there are');
  }

  /** Opens a room from the list, and waits until it has slid in. */
  async open(room, text) {
    await this.view.row(room).tap();
    await this.still(this.view.message(text).last());
  }
}

await mainViewSuite((define) => {
  const check = (name, options, run) =>
    define(name, { ...options, phone: true }, async (view) => run(view, await Finger.on(view)));

  check('a room opens over the list, and Back leads to it', {}, async (view, finger) => {
    const { page } = view;
    await view.sees(view.row('Harbor Plans'));
    await finger.open('Harbor Plans', PIER);
    await view.seesNot(view.row('Harbor Plans'), 'the list is behind the room');
    await eventually(() => view.title.innerText(), 'Harbor Plans');
    await view.button('Back').tap();
    await view.sees(view.row('Harbor Plans'));
    await view.seesNot(view.message(PIER));

    // The phone's own Back does the same.
    await finger.open('Garden Club', 'Rain is due tonight');
    await eventually(
      async () => (await view.asked('timeline.markRead')).some(({ roomId }) => roomId === GARDEN),
      true,
      'the room is read once it was looked at'
    );
    await page.goBack();
    await view.sees(view.row('Garden Club'));
    await page.getByRole('link', { name: 'Garden Club', exact: true }).waitFor();
  });

  check('a swipe brings the list, and takes it away', {}, async (view, finger) => {
    const { page } = view;
    const trail = view.row('Trail Notes');
    await finger.open('Harbor Plans', PIER);
    await finger.swipe([20, 300], [350, 300]);
    await view.sees(trail);
    // The strip of the room that still shows goes back to it.
    await finger.still(trail);
    await page.touchscreen.tap(375, 400);
    await view.seesNot(trail);
    await view.sees(view.message(PIER));

    await finger.still(view.message(PIER));
    await finger.swipe([20, 300], [350, 300]);
    await view.sees(trail);
    await finger.still(trail);
    await finger.swipe([350, 300], [20, 300]);
    await view.seesNot(trail);
    await view.sees(view.message(PIER));

    // Another room can be opened from there.
    await finger.still(view.message(PIER));
    await finger.swipe([20, 300], [350, 300]);
    await finger.still(trail);
    await trail.tap();
    await view.sees(view.message('Trail note 260'));
    await eventually(() => view.title.innerText(), 'Trail Notes');
  });

  check('a long press opens the menu of a message', {}, async (view, finger) => {
    const { page } = view;
    await finger.open('Harbor Plans', PIER);
    await finger.hold(PIER);
    assert.deepEqual(await finger.offered(), [
      'React with thumbsup',
      'React with heart',
      'React with joy',
      'React with tada',
      'Add Reaction',
      'Reply',
      'Reply in Thread',
      'Edit Message',
      'Read Receipts',
      'Copy Text',
      'Select Text',
      'Copy Link',
      'Pin Message',
      'Delete',
    ]);
    await finger.rowsFitFinger();
    // Back puts the menu away, and stays in the room.
    await page.goBack();
    await finger.gone();
    await view.sees(view.message(PIER));

    await finger.hold(TIDES);
    await finger.sheet.getByRole('button', { name: 'Report', exact: true }).waitFor();
    await finger.rowsFitFinger();
    await finger.pick('React with heart');
    await view.timeline.getByRole('button', { name: '❤️ 1', exact: true }).waitFor();
    await view.askedFor('timeline.react', {
      ...live,
      itemId: '$tides',
      key: '❤️',
      shortcode: 'heart',
    });
    await view.timeline.getByRole('button', { name: '👍 2', exact: true }).tap();
    await view.timeline.getByRole('button', { name: '👍 3', exact: true }).waitFor();

    await finger.hold(TIDES);
    await finger.pick('Copy Text');
    await view.copies(TIDES);
    await finger.gone();

    await finger.hold(TIDES);
    await finger.pick('Select Text');
    await finger.sheet.getByRole('button', { name: 'Copy All' }).waitFor();
    await finger.sheet.getByText(TIDES, { exact: true }).waitFor();
    await page.goBack();
    await finger.gone();
  });

  check('a swipe on a message replies to it', {}, async (view, finger) => {
    const { page } = view;
    await finger.open('Harbor Plans', PIER);
    const box = await view.message(TIDES).last().boundingBox();
    const y = box.y + box.height / 2;
    await finger.swipe([box.x + 220, y], [box.x + 60, y]);
    await view.button('Cancel reply').waitFor();
    await view.composer.tap();
    await page.keyboard.type('Then at one');
    await view.button('Send').tap();
    await view.sees(view.message('Then at one'));
    const [sent] = await view.asked('timeline.send');
    assert.equal(sent.roomId, HARBOR);
    assert.equal(sent.replyTo, '$tides');
    assert.equal(sent.content.body, 'Then at one');
    await view.button('Cancel reply').waitFor({ state: 'detached' });
  });

  check('a room to read only takes no reply', {}, async (view, finger) => {
    const gates = 'Gates close at six';
    await finger.open('Notices', gates);
    await finger.hold(gates);
    const sheet = finger.sheet.getByRole('button');
    assert.deepEqual(
      (await sheet.allInnerTexts()).filter((name) => name.trim().startsWith('Reply')),
      []
    );
    await view.page.goBack();
    await finger.gone();
    const box = await view.message(gates).last().boundingBox();
    const y = box.y + box.height / 2;
    await finger.swipe([box.x + 220, y], [box.x + 60, y]);
    await view.page.waitForTimeout(300);
    assert.equal(await view.button('Cancel reply').count(), 0);
    await view.sees(view.message(gates));
  });

  check('a message is edited in the message box', {}, async (view, finger) => {
    const { page } = view;
    await finger.open('Harbor Plans', PIER);
    await view.composer.tap();
    await page.keyboard.type('Not sent yet');
    await finger.hold(PIER);
    await finger.pick('Edit Message');
    await page.getByText('Editing Message').waitFor();
    await eventually(() => view.composer.innerText(), PIER);
    await view.button('Cancel editing').tap();
    await eventually(() => view.composer.innerText(), 'Not sent yet', 'the draft is back');

    await finger.hold(PIER);
    await finger.pick('Edit Message');
    await eventually(() => view.composer.innerText(), PIER);
    await view.composer.tap();
    await page.keyboard.press(LINE_END);
    await page.keyboard.type(' at two');
    await view.button('Send').tap();
    await view.sees(view.message(`${PIER} at two (edited)`));
    await page.getByText('Editing Message').waitFor({ state: 'detached' });
    const [edit] = await view.asked('timeline.edit');
    assert.equal(edit.itemId, '$pier');
    assert.equal(edit.content.body, `${PIER} at two`);
    assert.deepEqual(await view.asked('timeline.send'), []);
    await eventually(() => view.composer.innerText(), 'Not sent yet', 'the draft is back again');
  });

  check('a message is deleted from a sheet', {}, async (view, finger) => {
    await finger.open('Harbor Plans', PIER);
    await finger.hold(TIDES);
    await finger.pick('Delete');
    await finger.sheet.getByText('You can’t undo this.').waitFor();
    await finger.sheet.getByRole('textbox').fill('Wrong day');
    await finger.pick('Delete');
    await finger.gone();
    await view.sees(view.message('This message has been deleted. Wrong day'));
    await view.askedFor('timeline.redact', { ...live, itemId: '$tides', reason: 'Wrong day' });
  });

  check("the room's menu holds what the header has no room for", {}, async (view, finger) => {
    const { page } = view;
    await view.world('change', HARBOR, {}, { pinnedEventIds: ['$survey'] });
    await finger.open('Harbor Plans', PIER);
    const more = view.button('More options');
    await more.tap();
    await finger.settled();
    const items = (await finger.offered()).map((item) => item.replace(/\s+/g, ' '));
    assert.deepEqual(items, [
      'Pinned Messages 1',
      'Recent Mentions',
      'Mark as Read',
      'Notifications',
      'Load media manually',
      'Invite',
      'Copy Link',
      'Room Settings',
      'Jump to Time',
      'Leave Room',
    ]);
    await page.goBack();
    await finger.gone();

    // The members have a button beside it.
    await view.button('Members').tap();
    await finger.sheet.getByText('5 Members').waitFor();
    await view.sees(finger.sheet.getByRole('button', { name: 'Dov Ashby' }));
    await finger.sheet.getByRole('button', { name: 'Close members' }).tap();
    await finger.gone();

    await more.tap();
    await finger.settled();
    await finger.sheet.getByRole('button', { name: /^Pinned Messages/ }).tap();
    await finger.gone();
    const pins = page.getByRole('complementary', { name: 'Pinned Messages' });
    await view.sees(pins.getByText('The dock survey is back'));
    await pins.getByText('The dock survey is back').tap();
    await view.sees(view.message('The dock survey is back'));

    await more.tap();
    await finger.pick('Recent Mentions');
    await finger.gone();
    const mentions = page.getByRole('complementary', { name: 'Recent Mentions' });
    await view.sees(mentions.getByText('No mentions in this room'));
    await page.goBack();
    await mentions.waitFor({ state: 'detached' });
    await view.sees(view.message('The dock survey is back'), 'still in the room');
  });

  check('the menu of a room in the list is a sheet', {}, async (view, finger) => {
    const { page } = view;
    // A phone turns a long press on a link into this.
    await view.row('Garden Club').click({ button: 'right' });
    await finger.sheet.getByRole('button', { name: 'Leave Room' }).waitFor();
    await finger.settled();
    await finger.rowsFitFinger();
    await page.goBack();
    await finger.gone();
    await view.row('Garden Club').click({ button: 'right' });
    await finger.pick('Mark as Read');
    await finger.gone();
    await view.askedFor('room.markRead', {
      roomId: GARDEN,
      private: false,
      mainOnly: false,
      keepMarkedUnread: false,
    });
    await page.getByRole('link', { name: 'Garden Club', exact: true }).waitFor();
  });

  check(
    'a finger scrolls back, and a tap leads to the newest',
    { chromium: 'a finger that scrolls' },
    async (view, finger) => {
      await finger.open('Trail Notes', 'Trail note 260');
      await finger.swipe([200, 250], [200, 650]);
      await finger.swipe([200, 250], [200, 650]);
      await view.seesNot(view.message('Trail note 260'));
      const latest = view.button('Jump to Latest');
      await latest.waitFor();
      // What arrives now moves nothing.
      const before = await view.settled('Trail note');
      await view.world('push', TRAIL, {
        id: '$late',
        sender: '@bram:example.org',
        text: 'Late to the trail',
      });
      await view.message('Late to the trail').waitFor({ state: 'attached' });
      assert.deepEqual(await view.settled('Trail note'), before);
      await latest.tap();
      await view.sees(view.message('Late to the trail'));
    }
  );
});
