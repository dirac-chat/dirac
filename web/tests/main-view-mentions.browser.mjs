// The mentions of the user beside a room, in the whole app on the mock
// backend: the column and what else has its place, going from mention to
// mention, one that comes while it is open, how far back it looks, the page
// it is in a narrow window and on a phone, and what each of it asks for.
import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';
import { BesideList, lit } from './support/besideList.mjs';

const ADA = '@ada:example.org';
const BRAM = '@bram:example.org';
const HARBOR = '!harbor:example.org';
const LEDGER = '!ledger:example.org';
const TRAIL = '!trail:example.org';
const trail = `/home/${TRAIL}`;
const ledger = `/home/${LEDGER}`;
const NEWEST = 'Trail note 260';
/** The day before, at noon. */
const NOON = Date.UTC(2031, 4, 13, 12);
const NARROW = { viewport: { width: 760, height: 800 } };

/**
 * Lets the page put off what React draws only when there is time, as one does
 * that is busy with what is typed: `window.busy(true)` until `busy(false)`.
 */
const keepsBusy = ({ context }) =>
  context.addInitScript(() => {
    const Real = window.MessageChannel;
    const later = [];
    let busy = false;
    window.busy = (now) => {
      busy = now;
      if (!busy) later.splice(0).forEach((post) => post());
    };
    // React asks for its next turn through one of these.
    window.MessageChannel = class extends Real {
      constructor() {
        super();
        const { port2 } = this;
        const post = port2.postMessage.bind(port2);
        port2.postMessage = (...args) => {
          if (busy) later.push(() => post(...args));
          else post(...args);
        };
      }
    };
  });

await mainViewSuite((define) => {
  const check = (name, options, run) =>
    define(name, options, (view) => run(view, new BesideList(view, 'Recent Mentions')));

  /** Notes of the trail that name the user; the newest 60 are on the device. */
  const mark = async (view, ...notes) => {
    await view.message(NEWEST).waitFor();
    // eslint-disable-next-line no-restricted-syntax
    for (const note of notes) {
      // eslint-disable-next-line no-await-in-loop
      await view.world('patch', TRAIL, `$note-${note}`, { highlighted: true });
    }
  };
  /**
   * Six hundred notes, one each hour, the newest 60 of them on the device
   * until `timeline.paginate` is released.
   */
  const longTrail = async (view, ...marked) => {
    await view.message(NEWEST).waitFor();
    await view.world('hold', 'timeline.paginate');
    const events = Array.from({ length: 600 }, (_, index) => ({
      id: `$note-${index + 1}`,
      sender: ADA,
      text: `Trail note ${index + 1}`,
      ts: NOON - (600 - index) * 60 * 60_000,
      highlighted: marked.includes(index + 1),
    }));
    await view.world('history', TRAIL, events, 60);
    await view.message('Trail note 600').waitFor();
  };
  const asks = async (view, command) => (await view.asked(command)).length;

  check(
    'one goes from mention to mention, and is asked for once',
    { at: trail },
    async (view, list) => {
      const { page } = view;
      await longTrail(view, 595, 520, 300, 50);
      await page.getByText('4 Members').waitFor();
      await lit(view, 'Members');
      await list.toggle.click();
      await list.lists('$note-595', '$note-520');
      await lit(view, 'Recent Mentions');
      assert.equal(await page.getByText('4 Members').count(), 0, 'the members made room');
      await list.marks(undefined);
      await list.text('Back to 9 May 2031').waitFor();
      await view.world('release', 'timeline.paginate');

      await list.row('$note-520').getByText('Trail note 520').click();
      await view.sees(view.message('Trail note 520'));
      await list.marks('$note-520');
      assert.match(page.url(), /%24note-520\/?\?beside=mentions$/);
      await list
        .row('$note-595')
        .getByRole('button', { name: 'Go to the message of Ada Quill' })
        .click();
      await view.sees(view.message('Trail note 595'));
      await list.marks('$note-595');
      await page.goBack();
      await view.sees(view.message('Trail note 520'));
      await list.marks('$note-520');
      await list.lists('$note-595', '$note-520');
      assert.equal(await asks(view, 'room.mentions'), 1);

      // Further back until one is found, then to the start.
      await list.button('Search further back').click();
      await list.lists('$note-595', '$note-520', '$note-300');
      await list.text('Back to 26 Apr 2031').waitFor();
      await list.button('Search further back').click();
      await list.lists('$note-595', '$note-520', '$note-300', '$note-50');
      await list.text('Back to the start of the room').waitFor();
      assert.equal(await list.button('Search further back').count(), 0);
      assert.equal(await asks(view, 'room.mentions'), 9);

      // Its button closes it, and the members are back.
      await list.toggle.click();
      await list.gone();
      await page.getByText('4 Members').waitFor();
      await lit(view, 'Members');
      await view.sees(view.message('Trail note 520'), 'the room stays where it is');
    }
  );

  check('members, search, mentions and pins share one place', { at: trail }, async (view, list) => {
    const { page } = view;
    const pins = new BesideList(view, 'Pinned Messages');
    await mark(view, 255);
    await page.getByRole('textbox', { name: 'Search messages' }).click();
    await page.keyboard.type('note 1');
    await page.keyboard.press('Enter');
    const results = page.getByTestId('search-column');
    await results.getByText(/^\d+ results$/).waitFor();
    await lit(view, undefined);
    const scrolled = () =>
      results.evaluate((column) =>
        Array.from(column.querySelectorAll('*')).reduce(
          (top, one) => Math.max(top, one.scrollTop),
          0
        )
      );
    await results.hover();
    await page.mouse.wheel(0, 900);
    await eventually(async () => (await scrolled()) > 600, true, 'the results were scrolled');
    // The cursor of the results goes into the address once they rest.
    await eventually(() => page.url().includes('at='), true);
    const place = await scrolled();
    const searches = async () =>
      (await view.asked('raw.request')).filter(({ path }) => path.endsWith('/search')).length;
    const asked = await searches();
    const bar = await page.getByTestId('room-header-search').boundingBox();
    const at = await list.toggle.boundingBox();

    await list.toggle.click();
    await list.lists('$note-255');
    await lit(view, 'Recent Mentions');
    assert.equal(await results.isVisible(), false);
    assert.deepEqual(await page.getByTestId('room-header-search').boundingBox(), bar);
    assert.deepEqual(await list.toggle.boundingBox(), at, 'the button stays under the pointer');
    assert.equal(
      await page.getByRole('textbox', { name: 'Search messages' }).inputValue(),
      'note 1'
    );
    await pins.toggle.click();
    await list.gone();
    await pins.text('No pinned messages').waitFor();
    await lit(view, 'Pinned Messages');
    await list.toggle.click();
    await pins.gone();
    await list.button('Close').click();
    await list.gone();
    await results.getByText(/^\d+ results$/).waitFor();
    assert.ok(Math.abs((await scrolled()) - place) <= 1, 'the results are where they were');
    assert.equal(await searches(), asked, 'and were not asked for again');

    // A new search takes the place, and so do the members.
    await list.toggle.click();
    await list.lists('$note-255');
    await page.getByRole('textbox', { name: 'Search messages' }).click();
    await page.keyboard.press('Enter');
    await list.gone();
    await results.getByText(/^\d+ results$/).waitFor();
    await list.toggle.click();
    await list.lists('$note-255');
    await view.button('Members').click();
    await list.gone();
    await page.getByText('4 Members').waitFor();
    assert.equal(await results.count(), 0);
    assert.equal(page.url().includes('?'), false, page.url());
  });

  check('a mention that comes is told, and moves nothing', { at: trail }, async (view, list) => {
    await mark(view, 255, 250, 245, 240, 235, 230, 225, 220, 215, 210, 205);
    await list.toggle.click();
    await eventually(async () => (await list.ids()).length, 11);
    const say = (id, text, highlighted = true) =>
      view.world('push', TRAIL, { id, sender: BRAM, text, highlighted });
    await list.scroll(150);
    const before = await list.top('$note-240');
    await say('$come', 'Robin, over here');
    await list.button('1 new mention').waitFor();
    assert.equal(await list.top('$note-240'), before, 'no row moved');
    assert.equal((await list.ids())[0], '$note-255');
    await say('$chat', 'Nothing for you', false);
    await say('$more', 'Robin, once more');
    await list.button('2 new mentions').waitFor();
    // One that is deleted before anyone looked is no news.
    await view.world('patch', TRAIL, '$come', { body: { t: 'redacted' }, highlighted: false });
    await list.button('1 new mention').waitFor();
    await list.button('1 new mention').click();
    await list.button('1 new mention').waitFor({ state: 'detached' });
    assert.deepEqual((await list.ids()).slice(0, 2), ['$more', '$note-255']);
    await view.sees(list.text('Robin, once more'));
    assert.equal(await asks(view, 'room.mentions'), 1);

    // One in the list that is deleted leaves it; one that is edited stays.
    await list.watch();
    await view.world('patch', TRAIL, '$note-255', {
      edited: true,
      body: {
        t: 'message',
        eventType: 'm.room.message',
        content: { msgtype: 'm.text', body: 'Trail note, corrected' },
      },
    });
    await list.row('$note-255').getByText('Trail note, corrected').waitFor();
    await list.neverFewerThan(12);
    await view.world('patch', TRAIL, '$note-255', { body: { t: 'redacted' }, highlighted: false });
    await list.row('$note-255').waitFor({ state: 'detached' });
  });

  check(
    'the first mention of an empty list shows at once',
    { at: `/home/${HARBOR}` },
    async (view, list) => {
      await list.toggle.click();
      await list.text('No mentions in this room').waitFor();
      assert.equal(await list.button('Search further back').count(), 0);
      await view.world('push', HARBOR, {
        id: '$you',
        sender: ADA,
        text: 'Robin?',
        highlighted: true,
      });
      await list.lists('$you');
      assert.equal(await list.column.getByText('new').count(), 0);
    }
  );

  check('mentions not read yet have a dot until they are opened', {}, async (view, list) => {
    await view.openRoom('Ledger 4 unread messages, 1 mention');
    await view.message('The audit is done').waitFor();
    await eventually(
      () => asks(view, 'timeline.markRead').then((count) => count > 0),
      true,
      'read'
    );
    await list.toggle.click();
    await list.lists('$sign');
    const dot = list.column.getByRole('img', { name: 'Unread' });
    await dot.waitFor();
    // Closed and opened again, it is still there.
    await list.toggle.click();
    await list.gone();
    await list.toggle.click();
    await dot.waitFor();
    await list.row('$sign').click();
    await dot.waitFor({ state: 'detached' });
    assert.equal(await asks(view, 'notifications.stillUnread'), 1);
    // A room without any is not looked through.
    await view.openRoom('Garden Club 2 unread messages');
    await view.message('Rain is due tonight').waitFor();
    assert.equal(await asks(view, 'notifications.stillUnread'), 1);
  });

  check(
    'messages with the name count on request, and show it',
    { at: ledger },
    async (view, list) => {
      await view.message('The audit is done').waitFor();
      await view.world('push', LEDGER, {
        id: '$ask',
        sender: BRAM,
        text: 'ask robin about the keys',
      });
      await list.toggle.click();
      await list.lists('$sign');
      await list.row('$sign').getByText('please sign').waitFor();
      await list.watch();
      const names = list.column.getByRole('switch', { name: 'Also messages with my name' });
      await names.click();
      await list.lists('$ask', '$sign');
      await list.row('$ask').locator('mark', { hasText: 'robin' }).waitFor();
      await list.neverFewerThan(1);
      // Kept on this device.
      await list.toggle.click();
      await list.gone();
      await list.toggle.click();
      await list.lists('$ask', '$sign');
      assert.equal(await names.getAttribute('aria-checked'), 'true');
      await names.click();
      await list.lists('$sign');
    }
  );

  check('one press looks far back, and stops when told', { at: trail }, async (view, list) => {
    await view.message(NEWEST).waitFor();
    const events = Array.from({ length: 3000 }, (_, index) => ({
      id: `$old-${index}`,
      sender: ADA,
      text: `Old ${index}`,
      ts: Date.UTC(2031, 4, 14, 12) - (3000 - index) * 30 * 60_000,
    }));
    await view.world('history', TRAIL, events, 60);
    await list.toggle.click();
    await list.text('No mentions since 12 May 2031').waitFor();
    await view.world('hold', 'room.mentions');
    await list.button('Search further back').click();
    await list.button('Stop').click();
    await list.button('Stop').waitFor({ state: 'detached' });
    await view.world('release', 'room.mentions');
    await list.button('Search further back').waitFor();
    const before = await asks(view, 'room.mentions');
    assert.ok(before <= 2, `${before} pages before it was stopped`);
    // At most 2,500 messages for one press, a hundred with each page, and one
    // look at what arrived since.
    await list.button('Search further back').click();
    await list.button('Search further back').waitFor();
    assert.equal((await asks(view, 'room.mentions')) - before, 26);
    await list
      .text(/^No mentions since \d+ March 2031$|^No mentions since \d+ Mar 2031$/)
      .waitFor();
    await list.button('Search further back').click();
    await list.text('No mentions in this room').waitFor();
  });

  check('what is missing is said beside what is there', { at: trail }, async (view, list) => {
    await longTrail(view, 595, 520);
    await view.world('hold', 'room.mentionsLoaded');
    await view.world('hold', 'room.mentions');
    await list.toggle.click();
    await list.column.getByRole('status', { name: 'Loading' }).waitFor();
    await view.world('release', 'room.mentionsLoaded');
    // This device's own, while the homeserver still answers.
    await list.lists('$note-595');
    assert.equal(await list.column.getByRole('status', { name: 'Loading' }).count(), 0);
    await view.world('refuse', 'room.mentions', 'M_NOT_TODAY');
    await view.world('release', 'room.mentions');
    await list.text('Older mentions could not be loaded.').waitFor();
    await list.lists('$note-595');
    assert.equal(await list.column.getByText('M_NOT_TODAY').count(), 0);
    await view.world('allow', 'room.mentions');
    await list.button('Retry').click();
    await list.lists('$note-595', '$note-520');
    await list.text('Back to 9 May 2031').waitFor();
    assert.equal(await list.button('Retry').count(), 0);
  });

  check('a mention that cannot be read says so in its row', { at: trail }, async (view, list) => {
    await mark(view, 255);
    await view.world('refuse', 'room.mention');
    await list.toggle.click();
    await list.row('$note-255').getByText('This message could not be loaded.').waitFor();
    await list.button('Go to the message').click();
    await view.sees(view.message('Trail note 255'));
  });

  check(
    'a mention held back is no failure, and the keyboard stays on it',
    { at: trail },
    async (view, list) => {
      await mark(view, 255, 250);
      await view.world('withhold', 1);
      await list.toggle.click();
      await list.lists('$note-255', '$note-250');
      // The keys go through the gray rows as well.
      await view.page.keyboard.press('ArrowDown');
      await view.page.keyboard.press('ArrowDown');
      await list.focuses('$note-250');
      await view.page.waitForTimeout(1000);
      const failure = list.column.getByText('This message could not be loaded.');
      assert.equal(await failure.count(), 0);
      await view.world('withhold', 0);
      await list.text('Trail note 250').waitFor();
      await list.focuses('$note-250');
      assert.equal(await view.page.locator(':focus').getAttribute('data-open'), 'true');
      await list.watch();
      await view.world('withhold', 1);
      await view.page.waitForTimeout(300);
      await list.neverFewerThan(2);
      // One that could not be read is read again: its row says something else.
      await list.toggle.click();
      await list.gone();
      await view.world('withhold', 0);
      await view.world('refuse', 'room.mention');
      await list.toggle.click();
      await failure.nth(1).waitFor();
      await view.page.keyboard.press('ArrowDown');
      await view.page.keyboard.press('ArrowDown');
      await list.focuses('$note-250');
      await view.world('allow', 'room.mention');
      await view.world('withhold', 1);
      await view.page.waitForTimeout(300);
      await view.world('withhold', 0);
      await list.text('Trail note 250').waitFor();
      await list.focuses('$note-250');
      await view.page.keyboard.press('Enter');
      await view.sees(view.message('Trail note 250'));
      await list.focuses('$note-250');
    }
  );

  check('an encrypted room says what an index is good for', { at: trail }, async (view, list) => {
    await mark(view, 255);
    await view.world('change', TRAIL, { encrypted: true });
    await view.over.getByText('Show link previews here?').waitFor();
    await view.page.keyboard.press('Escape');
    await view.over.getByText('Show link previews here?').waitFor({ state: 'detached' });
    await list.toggle.click();
    await list.text('With a search index, older mentions show at once.').waitFor();
    await list.button('Search index').click();
    const settings = view.page.getByRole('heading', { name: 'Media & Search' });
    await settings.waitFor();
    await view.page.keyboard.press('Escape');
    await settings.waitFor({ state: 'detached' });
    await list.lists('$note-255');
    await list.button('Search further back').click();
    await list.text('Back to the start of the room').waitFor();
    assert.equal(await list.button('Search index').count(), 0, 'nothing more to search');
  });

  check('a mention in a thread opens in it', { at: ledger }, async (view, list) => {
    const { page } = view;
    await view.message('The audit is done').waitFor();
    await view.world(
      'push',
      LEDGER,
      {
        id: '$reply',
        sender: BRAM,
        text: 'Robin, see here',
        highlighted: true,
        threadRoot: '$fees',
      },
      { id: '$last', sender: BRAM, text: 'And the last word', threadRoot: '$fees' }
    );
    await list.toggle.click();
    await list.lists('$reply', '$sign');
    await list.row('$reply').getByText('Robin, see here').click();
    await view.sees(view.message('Robin, see here'));
    await view.sees(view.message('And the last word'));
    assert.match(decodeURIComponent(page.url()), /\$reply.*thread=\$fees/);
    await list.lists('$reply', '$sign');
    await list.marks('$reply');
  });

  check('what a message holds keeps its own click', { at: ledger }, async (view, list) => {
    const { page } = view;
    await view.message('The audit is done').waitFor();
    await view.world('push', LEDGER, {
      id: '$link',
      sender: BRAM,
      text: 'Robin, read https://example.org/plan and tell me what you think of it',
      highlighted: true,
    });
    await list.toggle.click();
    await list.lists('$link', '$sign');
    const opened = page.context().waitForEvent('page');
    // The first is in the words, the other in the preview below them.
    await list.row('$link').getByRole('link', { name: 'https://example.org/plan' }).first().click();
    await (await opened).close();
    await list.marks(undefined);
    // Marking its words is no press either.
    const words = list.row('$link').getByText(/tell me what/);
    const box = await words.boundingBox();
    await page.mouse.move(box.x + 4, box.y + box.height - 6);
    await page.mouse.down();
    await page.mouse.move(box.x + 90, box.y + box.height - 6, { steps: 5 });
    await page.mouse.up();
    assert.notEqual(await page.evaluate(() => String(window.getSelection())), '');
    await list.marks(undefined);
    await page.evaluate(() => window.getSelection().removeAllRanges());
    await words.click({ position: { x: 4, y: 6 } });
    await list.marks('$link');
  });

  check('the keyboard goes through the list', { at: trail }, async (view, list) => {
    const { page } = view;
    await mark(view, 255, 250, 180);
    await list.toggle.click();
    await list.lists('$note-255', '$note-250', '$note-180');
    await list.text('Trail note 180').waitFor();
    assert.equal(await list.hasFocus(), true, 'the keyboard is in the list');
    await list.focuses(undefined);
    await page.keyboard.press('ArrowDown');
    await list.focuses('$note-255');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await view.sees(view.message('Trail note 250'));
    await list.marks('$note-250');
    await list.focuses('$note-250');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await view.sees(view.message('Trail note 180'));
    await list.focuses('$note-180');
    await page.keyboard.press('ArrowUp');
    await list.focuses('$note-250');
    await page.keyboard.press('Escape');
    await list.gone();
    await view.ready();
    // A letter goes into the message field, also from the list.
    await list.toggle.click();
    await list.lists('$note-255', '$note-250', '$note-180');
    await page.keyboard.type('Boat');
    await eventually(() => view.composer.innerText(), 'Boat');
  });

  check(
    'a message sent right after a jump shows, however busy the page is',
    { at: trail, before: keepsBusy },
    async (view, list) => {
      const { page } = view;
      await mark(view, 255);
      await list.toggle.click();
      await list.lists('$note-255');
      const row = list.row('$note-255').getByText('Trail note 255');
      await row.waitFor();
      await page.evaluate(() => window.busy(true));
      await row.click();
      assert.match(page.url(), /%24note-255/);
      await view.composer.click();
      await page.keyboard.type('On my way');
      await page.keyboard.press('Enter');
      await view.message('On my way').waitFor();
      await page.evaluate(() => window.busy(false));
      await page.waitForTimeout(500);
      assert.equal(await view.inSight(view.message('On my way')), true);
    }
  );

  check('another room closes it, and Back brings it again', {}, async (view, list) => {
    const { page } = view;
    await view.openRoom('Trail Notes');
    await mark(view, 255);
    await list.toggle.click();
    await list.lists('$note-255');
    await view.openRoom('Garden Club 2 unread messages');
    await view.message('Rain is due tonight').waitFor();
    await list.gone();
    await lit(view, 'Members');
    await page.goBack();
    await view.message(NEWEST).waitFor();
    await list.lists('$note-255');
    assert.equal(await list.hasFocus(), false, 'the keyboard stays where it was');
    // A message sent, or the way to the newest, keeps it.
    await list.row('$note-255').click();
    await view.composer.click();
    await page.keyboard.type('On my way');
    await page.keyboard.press('Enter');
    await view.sees(view.message('On my way'));
    await list.lists('$note-255');
    await list.marks('$note-255');
  });

  check(
    'a link opens the room with them',
    { at: `${trail}?beside=mentions` },
    async (view, list) => {
      await view.message(NEWEST).waitFor();
      await list.text('Back to 9 May 2031').or(list.text('No mentions since 9 May 2031')).waitFor();
      await lit(view, 'Recent Mentions');
      assert.equal(await list.hasFocus(), false);
      await list.button('Close').click();
      await list.gone();
      await view.ready();
    }
  );

  check(
    'a narrow window shows them as a page',
    { at: trail, screen: NARROW },
    async (view, list) => {
      const { page } = view;
      await mark(view, 255, 250, 245, 240, 235, 230, 225, 220, 215, 210, 205, 202);
      const more = view.button('More options').first();
      await more.click();
      await view.over.getByTestId('room-menu-mentions').click();
      await eventually(async () => (await list.ids()).length, 12);
      await view.seesNot(view.title, 'the page covers the header too');
      await view.seesNot(view.message(NEWEST));
      assert.equal(await list.hasFocus(), true);
      // Nothing below it is reached by the keys, or counts as seen.
      const read = await asks(view, 'timeline.markRead');
      await view.world('push', TRAIL, { id: '$under', sender: ADA, text: 'Under the page' });
      await view.world('unread', TRAIL, { messages: 1 });
      await view.message('Under the page').waitFor({ state: 'attached' });
      for (let i = 0; i < 6; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await page.keyboard.press('Shift+Tab');
      }
      assert.equal(
        await page.evaluate(
          () => !!document.activeElement.closest('[data-testid="room-composer"]')
        ),
        false
      );
      await page.waitForTimeout(500);
      assert.equal(await asks(view, 'timeline.markRead'), read, 'nothing was read');

      await list.scroll(300);
      const place = await list.top('$note-220');
      await list.row('$note-220').getByText('Trail note 220').click();
      await view.sees(view.message('Trail note 220'));
      await view.sees(view.title);
      assert.equal(await list.column.isVisible(), false);
      await page.goBack();
      await view.sees(list.text('Trail note 220'));
      assert.equal(await list.top('$note-220'), place, 'the list is where it was');
      await list.marks('$note-220');
      await list.focuses('$note-220');
      assert.equal(await asks(view, 'room.mentions'), 1);

      // A window made wider has room for a column: the same list.
      await list.column.evaluate((column) => {
        // eslint-disable-next-line no-param-reassign
        column.sameOne = true;
      });
      await page.setViewportSize({ width: 1280, height: 800 });
      await view.sees(view.title);
      await list.button('Close').waitFor();
      assert.equal(await list.column.evaluate((column) => column.sameOne), true);
      await page.setViewportSize(NARROW.viewport);
      await list.button('Back').waitFor();
      assert.equal(await asks(view, 'room.mentions'), 1);
      // The arrow gives the step in the history back that the page took.
      await list.button('Back').click();
      await list.gone();
      await view.sees(view.message('Under the page'));
      assert.equal(page.url().includes('beside'), false);
      await view.ready();
    }
  );

  check(
    'a page opened by a link is closed by its arrow',
    { at: `${trail}?beside=mentions`, screen: NARROW },
    async (view, list) => {
      await list.button('Back').click();
      await list.gone();
      await view.sees(view.message(NEWEST));
      await eventually(() => view.page.url().includes('beside'), false);
    }
  );

  check(
    'on a phone they are a page, and Back leads through it',
    { phone: true },
    async (view, list) => {
      const { page } = view;
      await view.row('Trail Notes').tap();
      await mark(view, 255, 210);
      await view.sees(view.message(NEWEST));
      const openMentions = async () => {
        await view.button('More options').tap();
        await page.getByTestId('room-menu-mentions').tap();
        await list.lists('$note-255', '$note-210');
        await view.sees(list.text('Trail note 255'));
      };
      await openMentions();
      await page.goBack();
      await list.gone();
      await view.sees(view.message(NEWEST), 'still in the room');

      await openMentions();
      await list.row('$note-210').getByText('Trail note 210').tap();
      await view.sees(view.message('Trail note 210'));
      await page.goBack();
      await view.sees(list.text('Trail note 210'));
      await list.marks('$note-210');
      await list.button('Back').tap();
      await list.gone();
      await view.sees(view.message(NEWEST));
      await page.goBack();
      await view.sees(view.row('Trail Notes'));
    }
  );

  // eslint-disable-next-line no-restricted-syntax
  for (const theme of ['light', 'dark']) {
    check(
      `its words can be read in the ${theme} theme`,
      { at: ledger, screen: { colorScheme: theme } },
      async (view, list) => {
        await view.message('The audit is done').waitFor();
        await list.toggle.click();
        await list.row('$sign').click();
        await list.marks('$sign');
        const contrast = await list.row('$sign').evaluate((row) => {
          const canvas = document.createElement('canvas');
          canvas.width = 1;
          canvas.height = 1;
          const context = canvas.getContext('2d', { willReadFrequently: true });
          const light = (color) => {
            context.fillStyle = color;
            context.fillRect(0, 0, 1, 1);
            const [r, g, b] = Array.from(context.getImageData(0, 0, 1, 1).data, (part) => {
              const share = part / 255;
              return share <= 0.04045 ? share / 12.92 : ((share + 0.055) / 1.055) ** 2.4;
            });
            return 0.2126 * r + 0.7152 * g + 0.0722 * b;
          };
          const words = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
          const ground = light(getComputedStyle(row).backgroundColor);
          const found = [];
          while (words.nextNode()) {
            const ink = light(getComputedStyle(words.currentNode.parentElement).color);
            found.push((Math.max(ink, ground) + 0.05) / (Math.min(ink, ground) + 0.05));
          }
          return { ground, least: Math.min(...found) };
        });
        assert.equal(contrast.ground > 0.5, theme === 'light', `the ground of ${theme}`);
        assert.ok(contrast.least >= 3, `contrast ${contrast.least}`);
      }
    );
  }
});
