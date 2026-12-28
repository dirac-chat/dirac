// What is open over the page while the window passes a phone's width, made
// wider or narrower or turned, in the whole app on the mock backend: the zoom
// of a picture, the page of a document, the place in a text, and what is
// written in a dialog stay with the focus in them; the frame alone changes.
import assert from 'node:assert/strict';
import { eventually, largestGap, mainViewSuite } from './support/mainView.mjs';
import { fingerOn } from './support/touch.mjs';
import {
  mediaServer,
  message,
  mxc,
  pdf,
  picture,
  pictureContent,
  rowOf,
  say,
  servePdfReader,
} from './support/mediaFiles.mjs';

const at = '/home/!harbor:example.org';
const TIDES = 'High tide is at noon';
const PIER = 'See you at the pier';
const WIDE = { width: 1280, height: 800 };
const NARROW = { width: 700, height: 800 };
const UPRIGHT = { width: 390, height: 844 };
const ASIDE = { width: 844, height: 390 };
/** How each starts, and what it becomes. */
const WINDOWS = {
  'a wide window': { first: WIDE, then: NARROW },
  'a narrow window': { first: NARROW, then: WIDE },
  'a phone held upright': { first: UPRIGHT, then: ASIDE, phone: true },
  'a phone on its side': { first: ASIDE, then: UPRIGHT, phone: true },
};

/** Resizes the window, and lets the app draw itself for it. */
const resize = async ({ page }, size) => {
  await page.setViewportSize(size);
  await page.waitForTimeout(300);
};

/** Keeps the element itself, to say later whether it is still the one shown. */
const remember = (locator) =>
  locator.evaluate((element) => {
    /** @type {any} */ (window).remembered = element;
  });
const remembered = (page) =>
  page.evaluate(() => {
    const element = /** @type {any} */ (window).remembered;
    const field = element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement;
    return {
      there: element.isConnected,
      value: field ? element.value : null,
      caret: field ? element.selectionStart : null,
      focused: document.activeElement === element,
    };
  });

/** Where the outermost frame around what is remembered stands. */
const frameOf = (page) =>
  page.evaluate(() => {
    let frame;
    for (let near = /** @type {any} */ (window).remembered; near; near = near.parentElement) {
      if (near.matches('[data-dialog-frame], [data-mobile-fullscreen], [role="dialog"]'))
        frame = near;
    }
    const { left, top, right, bottom, width } = frame.getBoundingClientRect();
    const within =
      left > -1 && top > -1 && right < window.innerWidth + 1 && bottom < window.innerHeight + 1;
    return { within, fills: width > window.innerWidth - 2 };
  });

/** Presses with the mouse, or with the finger on a phone. */
const press = ({ phone }, locator) => (phone ? locator.tap() : locator.click());
/** Presses an item of the menu that is open: a sheet's in a narrow window. */
const item = async (view, name) => {
  const { page } = view;
  const found = page
    .getByRole('button', { name, exact: true })
    .or(page.getByRole('menuitem', { name, exact: true }))
    .last();
  await found.waitFor();
  // A sheet comes up first.
  if (view.phone) await page.waitForTimeout(600);
  await press(view, found);
};
const ofMessage = async (view, text, name) => {
  const message = view.message(text).last();
  if (view.phone) {
    const touch = await fingerOn(view.page);
    const { x, y, height } = await message.boundingBox();
    await touch('touchStart', [x + 20, y + height / 2]);
    await view.button(name).waitFor();
    await touch('touchEnd');
  } else await message.click({ button: 'right' });
  await item(view, name);
};
const ofRoom = async (view, name) => {
  await press(view, view.button('More options').first());
  await item(view, name);
};

/**
 * The dialogs with something to write in: how each opens, and its field. A box
 * that `fits` is as high as what is in it.
 */
const DIALOGS = {
  'Report Message': {
    open: (view) => ofMessage(view, TIDES, 'Report'),
    field: (page) => page.getByRole('textbox', { name: 'Reason' }),
  },
  'Delete Message': {
    open: (view) => ofMessage(view, TIDES, 'Delete'),
    field: (page) => page.getByRole('textbox', { name: 'Reason (optional)' }),
  },
  "a question on a person's card": {
    open: async (view) => {
      await press(view, view.button('Profile of Ada Quill').last());
      await item(view, 'More about Ada Quill');
      await item(view, 'Report…');
    },
    field: (page) => page.getByTestId('user-profile').getByRole('textbox', { name: 'Reason' }),
  },
  'Invite people': {
    open: (view) => ofRoom(view, 'Invite'),
    field: (page) => page.getByRole('combobox', { name: 'Invite to Harbor Plans' }),
  },
  'Find Rooms': {
    open: (view) => view.page.keyboard.press('Control+k'),
    field: (page) => page.locator('input:focus').or(page.getByPlaceholder('Search').last()),
  },
  'Create poll': {
    fits: true,
    // In a phone's width, polls are in the sheet of Attach.
    open: async (view, width) => {
      if (width > 750) return press(view, view.button('Poll'));
      await press(view, view.button('Attach'));
      return item(view, 'Create poll');
    },
    field: (page) => page.getByPlaceholder('Ask a question…'),
  },
  'Join with Address': {
    fits: true,
    from: '/home/',
    open: async (view) => {
      await press(view, view.button('Add a room'));
      await item(view, 'Join with an address');
    },
    field: (page) => page.getByRole('textbox', { name: 'Address' }),
  },
  'Create Room': {
    fits: true,
    from: '/home/',
    open: async (view) => {
      await press(view, view.button('Add a room'));
      await item(view, 'Create Room');
    },
    field: (page) => page.locator('[data-create-name]'),
  },
};

await mainViewSuite((check) => {
  Object.entries(WINDOWS).forEach(([opened, { first, then, phone }]) => {
    const screen = { viewport: first };

    Object.entries(DIALOGS).forEach(([name, { from = at, open, field, fits }]) =>
      check(`${name}, opened in ${opened}`, { at: from, screen, phone }, async (view) => {
        const { page } = view;
        view.phone = phone;
        if (from === at) await view.message(PIER).waitFor();
        await open(view, first.width);
        const written = field(page);
        await written.waitFor();
        await written.click();
        await page.keyboard.type('half a word');
        await page.keyboard.press('ArrowLeft');
        await page.keyboard.press('ArrowLeft');
        await remember(written);
        const { height } = await written.boundingBox();
        const as = { there: true, value: 'half a word', caret: 9, focused: true };
        assert.deepEqual(await remembered(page), as);
        for (const size of [then, first]) {
          await resize(view, size);
          const now = `${size.width} px`;
          assert.deepEqual(await remembered(page), as, now);
          const { within, fills } = await frameOf(page);
          assert.ok(within, `${now}: all of it is in the window`);
          if (size === WIDE) assert.ok(!fills, `${now}: a box`);
          if (size === WIDE && fits) {
            const gap = await largestGap(written);
            assert.ok(gap < 60, `${now}: ${gap} px with nothing in them`);
          }
          const { height: left } = await written.boundingBox();
          assert.ok(left > height - 1, `${now}: ${left} px of ${height}, nothing is squeezed`);
        }
        if (fits && !phone) {
          // In a low window the rest of it can be scrolled to.
          await resize(view, { width: 1280, height: 360 });
          assert.ok((await frameOf(page)).within, 'a low window: all of the box is in it');
          const ends = await written.evaluate((field_) => {
            const frame = field_.closest('[data-dialog-frame], [data-mobile-fullscreen]');
            const last = [...frame.querySelectorAll('button, input, textarea, li')].pop();
            last.scrollIntoView({ block: 'nearest' });
            return [last.getBoundingClientRect().bottom, frame.getBoundingClientRect().bottom];
          });
          assert.ok(ends[0] <= ends[1] + 1, `a low window: ${ends}`);
          await resize(view, first);
        }
        // Writing goes on where it was.
        await page.keyboard.type('!');
        assert.equal((await remembered(page)).value, 'half a wo!rd');
      })
    );

    check(
      `a picture looked at closely, opened in ${opened}`,
      { at, screen, phone },
      async (view) => {
        const { page } = view;
        const server = await mediaServer(page);
        await view.message(TIDES).waitFor();
        server.has('chart', picture(1200, 800));
        await say(view, message('chart', pictureContent('chart', { w: 1200, h: 800, size: 1000 })));
        await view.timeline.getByTitle('chart.png').click();
        const large = view.over
          .or(page.getByRole('dialog', { name: 'Attachment' }))
          .locator('img[alt="chart.png"]')
          .first();
        await large.waitFor();
        await large.dblclick();
        await page.waitForTimeout(400);
        const start = await large.boundingBox();
        const [x, y] = [first.width / 2, first.height / 2];
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(x + 60, y - 40, { steps: 6 });
        await page.mouse.up();
        await page.waitForTimeout(400);
        const moved = await large.boundingBox();
        assert.ok(Math.abs(moved.x - start.x - 60) < 2, 'it was moved');
        await remember(large);
        /** How it is enlarged and moved, whatever room it has. */
        const shown = () =>
          large.evaluate((one) => {
            const all = [];
            for (let near = one; near && all.length < 3; near = near.parentElement)
              all.push(getComputedStyle(near).transform);
            return all.join(' ');
          });
        const before = await shown();
        assert.match(before, /matrix/);
        for (const size of [then, first]) {
          await resize(view, size);
          const now = `${size.width} px`;
          assert.equal((await remembered(page)).there, true, `${now}: the same picture`);
          assert.equal(await shown(), before, `${now}: as close, and as far aside`);
          const { within, fills } = await frameOf(page);
          assert.ok(within, `${now}: the frame is in the window`);
          assert.equal(fills, !!phone || size === NARROW, `${now}: the whole window, or a box`);
        }
        const back = await large.boundingBox();
        assert.ok(Math.abs(back.x - moved.x) < 2 && Math.abs(back.y - moved.y) < 2, 'where it was');
        // It closes as it did: with Back on a phone, and with a press beside the box.
        if (phone) await page.goBack();
        else {
          await resize(view, WIDE);
          await page.mouse.click(20, 400);
        }
        await large.waitFor({ state: 'detached' });
        await view.message(TIDES).waitFor();
      }
    );

    check(`a page of a PDF, opened in ${opened}`, { at, screen, phone }, async (view) => {
      const { page } = view;
      const server = await mediaServer(page);
      await servePdfReader(page);
      await view.message(TIDES).waitFor();
      server.has('plan', pdf(5), 'application/pdf');
      await say(
        view,
        message('plan', {
          msgtype: 'm.file',
          body: 'plan.pdf',
          url: mxc('plan'),
          info: { mimetype: 'application/pdf' },
        })
      );
      await rowOf(view, 'plan').getByRole('button', { name: 'Open PDF', exact: true }).click();
      await view.button('1/5').waitFor();
      await view.button('Next').click();
      await view.button('Next').click();
      await view.button('3/5').waitFor();
      await remember(page.locator('canvas').locator('..'));
      for (const size of [then, first]) {
        await resize(view, size);
        await view.button('3/5').waitFor();
        assert.equal((await frameOf(page)).within, true);
      }
      await page.keyboard.press('Escape');
      await page.locator('canvas').waitFor({ state: 'detached' });
    });

    check(`a place in a text, opened in ${opened}`, { at, screen, phone }, async (view) => {
      const { page } = view;
      const server = await mediaServer(page);
      await view.message(TIDES).waitFor();
      const lines = Array.from({ length: 400 }, (_, index) => `Line ${index + 1}`).join('\n');
      server.has('notes', Buffer.from(lines), 'text/plain');
      await say(
        view,
        message('notes', {
          msgtype: 'm.file',
          body: 'notes.txt',
          url: mxc('notes'),
          info: { mimetype: 'text/plain', size: lines.length },
        })
      );
      await rowOf(view, 'notes').getByRole('button', { name: 'Open File' }).click();
      const text = page.getByText('Line 1\nLine 2\n').last();
      await text.waitFor();
      await text.evaluate((element) => {
        let scroller = element;
        while (scroller && scroller.scrollHeight <= scroller.clientHeight + 100)
          scroller = scroller.parentElement;
        scroller.scrollTop = 2000;
        /** @type {any} */ (window).remembered = scroller;
      });
      for (const size of [then, first]) {
        await resize(view, size);
        assert.equal((await remembered(page)).there, true);
        assert.equal(
          await page.evaluate(() => /** @type {any} */ (window).remembered.scrollTop),
          2000
        );
      }
    });
  });

  // A sheet opened in a narrow window has a step of its own in the history.
  check(
    'Back leads out of what is open, once',
    { at, screen: { viewport: NARROW } },
    async (view) => {
      const { page } = view;
      await view.message(PIER).waitFor();
      await DIALOGS['Report Message'].open(view);
      const field = DIALOGS['Report Message'].field(page);
      await field.waitFor();
      await resize(view, WIDE);
      await page.goBack();
      await field.waitFor({ state: 'detached' });
      await view.message(PIER).waitFor();
      await eventually(() => page.url().includes('harbor'), true);
    }
  );
});
