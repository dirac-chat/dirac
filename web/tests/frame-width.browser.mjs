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
  recordedFilm,
  rowOf,
  say,
  servePdfReader,
} from './support/mediaFiles.mjs';

const at = '/home/!harbor:example.org';
const TIDES = 'High tide is at noon';
const PIER = 'See you at the pier';
/** The devices, in the settings on a page of their own (`preferences.html`). */
const DEVICES = '/home/!room:harbor.example?settings=devices';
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

/** What of the menus beside something is not in the window. */
const outside = (page) =>
  page.evaluate(() =>
    [...document.querySelectorAll('#portalContainer > div > div > *')]
      .map((one) => one.getBoundingClientRect())
      .filter(({ width }) => width > 0)
      .filter(
        ({ left, top, right, bottom }) =>
          left < 0 || top < 0 || right > window.innerWidth || bottom > window.innerHeight
      )
      .map(({ left, top, right, bottom }) => [left, top, right, bottom])
  );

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
/** Opens the menu of a message, which has the item `name`. */
const openMenu = async (view, text, name) => {
  const message = view.message(text).last();
  if (view.phone) {
    const touch = await fingerOn(view.page);
    const { x, y, height } = await message.boundingBox();
    await touch('touchStart', [x + 20, y + height / 2]);
    await view.button(name).waitFor();
    await touch('touchEnd');
  } else await message.click({ button: 'right' });
};
const ofMessage = async (view, text, name) => {
  await openMenu(view, text, name);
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
    open: (view) => view.page.keyboard.press('ControlOrMeta+k'),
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
  'Add Existing': {
    open: async (view, width) => {
      if (width <= 750) await press(view, view.button('Back').first());
      await press(view, view.page.getByRole('button', { name: /^Makers Guild/ }).first());
      await press(view, view.link('Browse Rooms'));
      await press(view, view.button('Add to Makers Guild'));
      await item(view, 'Existing room');
    },
    field: (page) => page.getByPlaceholder('Search').last(),
  },
  'Share to': {
    // Only Android hands the app what is shared.
    onPhone: true,
    page: {
      settings: { mediaAutoLoadDecided: true },
      before: ({ context }) =>
        context.addInitScript(() => {
          const shares = [{ text: 'From elsewhere', items: [] }];
          const answers = {
            'plugin:sharetarget|pop_share_queue': () => ({ shares: shares.splice(0) }),
          };
          Object.assign(window, {
            __TAURI_INTERNALS__: {
              invoke: async (command) => answers[command]?.(),
              transformCallback: () => 1,
            },
          });
        }),
    },
    field: (page) => page.getByPlaceholder('Share to room or DM…'),
  },
  'Add Account': {
    page: { file: 'shell' },
    from: '/home/?addAccount=',
    field: (page) => page.getByRole('dialog').locator('input[name="usernameInput"]'),
  },
  'the recovery key': {
    page: { file: 'preferences' },
    from: DEVICES,
    open: async (view) => {
      await view.page.evaluate(() =>
        /** @type {any} */ (window).preferences.world.session({
          verified: false,
          recovery: 'incomplete',
        })
      );
      await press(view, view.button('Verify this device'));
    },
    field: (page) => page.locator('input[name="keyInput"]'),
  },
  'the question for the password': {
    page: { file: 'preferences' },
    from: DEVICES,
    open: async (view) => {
      await press(view, view.button('Log out Old tablet'));
      const question = view.page.getByTestId('settings-question');
      await press(view, question.getByRole('button', { name: 'Log out', exact: true }));
    },
    field: (page) => page.getByTestId('log-out-devices').locator('input').first(),
  },
  // Nothing is written in these: what has the focus keeps it.
  'Leave Room': {
    open: (view) => ofRoom(view, 'Leave Room'),
    button: (page) =>
      page.getByTestId('leave-prompt').getByRole('button', { name: 'Cancel', exact: true }),
  },
  'Jump to Time': {
    open: async (view) => {
      await ofRoom(view, 'Jump to Time');
      const preset = view.button('Yesterday');
      await preset.waitFor();
      if (view.phone) await view.page.waitForTimeout(600);
      await press(view, preset);
    },
    button: (page) => page.locator('button[aria-pressed="true"]').filter({ hasText: 'Yesterday' }),
  },
};

await mainViewSuite((check) => {
  Object.entries(WINDOWS).forEach(([opened, { first, then, phone }]) => {
    const screen = { viewport: first };

    const here = Object.entries(DIALOGS).filter(([, { onPhone }]) => phone || !onPhone);
    here.forEach(([name, { page: where, from = at, open, field, button, fits }]) =>
      check(`${name}, opened in ${opened}`, { ...where, at: from, screen, phone }, async (view) => {
        const { page } = view;
        view.phone = phone;
        if (from === at) await view.message(PIER).waitFor();
        await open?.(view, first.width);
        const written = (field ?? button)(page);
        await written.waitFor();
        if (field) {
          await written.click();
          await page.keyboard.type('half a word');
          await page.keyboard.press('ArrowLeft');
          await page.keyboard.press('ArrowLeft');
        } else {
          // A sheet comes up first.
          await page.waitForTimeout(600);
          await written.focus();
        }
        await remember(written);
        const { height } = await written.boundingBox();
        const words = field ? { value: 'half a word', caret: 9 } : { value: null, caret: null };
        const as = { there: true, ...words, focused: true };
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
        if (!field) return;
        await page.keyboard.type('!');
        assert.equal((await remembered(page)).value, 'half a wo!rd');
      })
    );

    // On a phone the board stands in the page, in the place of the keyboard.
    if (!phone)
      check(`the search of the emoji, opened in ${opened}`, { at, screen }, async (view) => {
        const { page } = view;
        await view.message(PIER).waitFor();
        for (const button of ['Emoji', 'reaction']) {
          if (button === 'Emoji') await view.button('Emoji').last().click();
          else {
            await view.message(TIDES).last().click({ button: 'right' });
            await item(view, 'Add Reaction');
          }
          const search = page.locator('input[placeholder^="Search"]:not([aria-label])').last();
          await search.waitFor();
          await search.click();
          await page.keyboard.type('boa');
          await remember(search);
          const as = { there: true, value: 'boa', caret: 3, focused: true };
          for (const size of [then, first]) {
            await resize(view, size);
            assert.deepEqual(await remembered(page), as, `${button}, ${size.width} px`);
            assert.deepEqual(await outside(page), [], `${button}, ${size.width} px`);
          }
          await page.keyboard.type('t');
          assert.equal((await remembered(page)).value, 'boat');
          // Escape takes nothing that was typed.
          await search.fill('');
          await page.keyboard.press('Escape');
          await search.waitFor({ state: 'detached' });
        }
      });

    check(`menus, opened in ${opened}`, { at, screen, phone }, async (view) => {
      const { page } = view;
      view.phone = phone;
      await view.message(PIER).waitFor();
      const menus = {
        Report: () => openMenu(view, TIDES, 'Report'),
        'Leave Room': () => press(view, view.button('More options').first()),
      };
      for (const [name, open] of Object.entries(menus)) {
        await open();
        const last = view.button(name).last();
        await last.waitFor();
        if (phone) await page.waitForTimeout(600);
        await remember(last);
        for (const size of [then, first]) {
          await resize(view, size);
          assert.equal((await remembered(page)).there, true, `${name}, ${size.width} px`);
          assert.deepEqual(await outside(page), [], `${name}, ${size.width} px`);
        }
        await page.keyboard.press('Escape');
        await last.waitFor({ state: 'detached' });
      }
    });

    check(`a film that plays, in ${opened}`, { at, screen, phone }, async (view) => {
      const { page } = view;
      const server = await mediaServer(page);
      await view.message(TIDES).waitFor();
      server.has('short', recordedFilm(), 'video/webm');
      server.has('still', picture(320, 180));
      await say(
        view,
        message('short', {
          msgtype: 'm.video',
          body: 'short.webm',
          url: mxc('short'),
          info: {
            mimetype: 'video/webm',
            w: 320,
            h: 180,
            size: 20_000,
            duration: 60_000,
            thumbnail_url: mxc('still'),
            thumbnail_info: { mimetype: 'image/png', w: 320, h: 180, size: 1000 },
          },
        })
      );
      await rowOf(view, 'short').getByRole('button', { name: 'Watch', exact: true }).click();
      const film = rowOf(view, 'short').locator('video');
      await film.waitFor();
      await film.evaluate((one) => {
        one.loop = true;
        return one.play();
      });
      await remember(film);
      for (const size of [then, first]) {
        await resize(view, size);
        assert.equal((await remembered(page)).there, true, `${size.width} px`);
        assert.equal(await film.evaluate((one) => one.paused), false, `${size.width} px: it plays`);
      }
    });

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
