// Going from one room to another in the whole app, on the mock backend. The
// room that is left stays on screen until the next one is drawn, and from the
// moment another one is chosen nothing may reach it any more.
import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';
import { inChromium } from './support/touch.mjs';

const ATTIC = '!attic:example.org';
const TRAIL = '!trail:example.org';
const LOOMS = '!looms:example.org';
const GUILD = '!guild:example.org';
const CRAFTS = '!crafts:example.org';
const inAttic = { at: `/home/${ATTIC}/` };

const sent = async (view) =>
  (await view.asked('timeline.send')).map(({ roomId, content }) => [roomId, content.body]);
/** What stands in the message box, without what the editor puts there itself. */
const written = (view) =>
  view.composer.evaluate((box) => {
    const copy = box.cloneNode(true);
    copy.querySelectorAll('[data-slate-placeholder]').forEach((one) => one.remove());
    return Array.from(copy.querySelectorAll('[data-slate-node="element"]'), (line) =>
      line.textContent.replaceAll('\uFEFF', '')
    ).join('\n');
  });
const opened = async (view, name) => {
  await eventually(() => view.title.innerText(), name, 'the room that is open');
  await view.composer.waitFor();
};
const write = async (view, text) => {
  await view.composer.click();
  await view.page.keyboard.type(text);
  await eventually(() => written(view), text);
};
/** Slows the processor, where the browser can: elsewhere the room is there sooner. */
const slowed = async (view, rate) => {
  if (!inChromium(view.page)) return;
  const cdp = await view.context.newCDPSession(view.page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate });
};

/**
 * Chooses a room in the page, as `choose` does, and before the page can draw
 * anything does to the room on screen all that a user can: types, pastes,
 * drops a file and presses Enter. Says whether that room was still there.
 */
const overrun = (view, choose, given) =>
  view.page.evaluate(
    async ([source, argument]) => {
      const box = document.querySelector('[data-editable-name="RoomInput"]');
      const place = document.querySelector('[data-testid="timeline"]').getBoundingClientRect();
      const event = (Type, name, more) =>
        new Type(name, { bubbles: true, cancelable: true, ...more });
      // eslint-disable-next-line no-new-func
      await new Function('argument', source)(argument);
      // What the choice does at once is done; nothing is drawn in between.
      for (let step = 0; step < 100; step += 1) await null;
      if (!box.isConnected) return false;
      document.execCommand('insertText', false, 'astray');
      const files = new DataTransfer();
      files.items.add(new File(['astray'], 'astray.txt', { type: 'text/plain' }));
      const text = new DataTransfer();
      text.setData('text/plain', 'astray');
      document.activeElement.dispatchEvent(event(ClipboardEvent, 'paste', { clipboardData: text }));
      document.activeElement.dispatchEvent(
        event(ClipboardEvent, 'paste', { clipboardData: files })
      );
      const under = document.elementFromPoint(
        place.left + place.width / 2,
        place.top + place.height / 2
      );
      under.dispatchEvent(event(DragEvent, 'dragover', { dataTransfer: files }));
      const drop = event(DragEvent, 'drop', { dataTransfer: files });
      under.dispatchEvent(drop);
      if (!drop.defaultPrevented) throw new Error('the browser would open the file');
      document.activeElement.dispatchEvent(event(KeyboardEvent, 'keydown', { key: 'Enter' }));
      return true;
    },
    [choose, given]
  );
const pressRow =
  "Array.from(document.querySelectorAll('a')).find((row) => row.innerText.includes(argument)).click()";

/** The app looks for two seconds, which a slow machine needs for what follows. */
const lookLonger = (view) =>
  view.page.evaluate(() => {
    const later = window.setTimeout;
    window.setTimeout = /** @type {any} */ (
      (run, ms, ...given) => later(run, ms === 2000 ? 60_000 : ms, ...given)
    );
  });

/** Opens a room that is in two spaces, one of which the app waits to hear of. */
const lookUpLooms = async (view) => {
  const { page, over } = view;
  const child = (roomId) => ({ roomId, order: 'a', suggested: false, ts: 1 });
  await view.world('holdRoom', CRAFTS);
  await view.world('setSpaces', [
    { roomId: GUILD, children: [child(LOOMS)] },
    { roomId: CRAFTS, children: [child(LOOMS)] },
  ]);
  // Until the page has taken that in, the room is in one space and opens at once.
  await page.locator(`button[data-id="${CRAFTS}"]`).waitFor();
  await page.keyboard.press('ControlOrMeta+k');
  await over.getByRole('textbox').fill('Looms');
  await eventually(async () => (await view.offered())[0]?.startsWith('Looms'), true);
  await page.keyboard.press('Enter');
  await over.getByRole('textbox').waitFor({ state: 'detached' });
};

mainViewSuite((check) => {
  check('letters typed while the next room is drawn go to it', inAttic, async (view) => {
    const { page } = view;
    await opened(view, 'Attic');
    await view.openRoom('Trail Notes');
    await opened(view, 'Trail Notes');
    await write(view, 'Dear all');
    await view.openRoom('Attic');
    await opened(view, 'Attic');
    await write(view, 'For the attic');

    await slowed(view, 8);
    await view.row('Trail Notes').click();
    await page.keyboard.type(', see you there', { delay: 10 });
    await page.keyboard.press('Enter');
    await slowed(view, 1);
    await opened(view, 'Trail Notes');
    // The Enter counts only once the room is there: then the message goes out.
    await eventually(
      async () =>
        (await sent(view)).length > 0 || (await written(view)) === 'Dear all, see you there',
      true,
      'all letters are sent, or in the message box'
    );
    if ((await sent(view)).length === 0) {
      await view.ready();
      await page.keyboard.press('Enter');
    }
    await eventually(() => sent(view), [[TRAIL, 'Dear all, see you there']]);
    await view.openRoom('Attic');
    await opened(view, 'Attic');
    await eventually(() => written(view), 'For the attic');
  });

  for (const [way, choose, given, byAddress] of [
    ['a row that is pressed', pressRow, 'Trail Notes'],
    ['a link', 'window.location.hash = argument', `#/home/${TRAIL}/`],
    [
      'Back',
      // The browser goes back a moment after it is asked to.
      "return new Promise((went) => { addEventListener('popstate', () => went(), { once: true }); history.back(); })",
    ],
    ['an address after another', 'window.location.hash = argument', `#/home/${TRAIL}/`, true],
  ]) {
    check(`nothing reaches the room before: ${way}`, inAttic, async (view) => {
      await opened(view, 'Attic');
      if (!byAddress) {
        await view.openRoom('Trail Notes');
        await opened(view, 'Trail Notes');
        await view.openRoom('Attic');
      }
      await opened(view, 'Attic');
      await write(view, 'For the attic');
      // The browser's Back draws the next room at once.
      assert.equal(await overrun(view, choose, given), way !== 'Back');
      await opened(view, 'Trail Notes');
      assert.deepEqual(await sent(view), []);
      assert.equal(await written(view), '');
      assert.equal(await view.page.getByText('astray').count(), 0);
      await view.openRoom('Attic');
      await opened(view, 'Attic');
      await eventually(() => written(view), 'For the attic');
      assert.equal(await view.page.getByText('astray').count(), 0);
      await view.composer.click();
      await view.page.keyboard.press('Enter');
      await eventually(() => sent(view), [[ATTIC, 'For the attic']]);
    });
  }

  check('a room in two spaces is looked up first', inAttic, async (view) => {
    const { page } = view;
    await opened(view, 'Attic');
    await write(view, 'For the attic');
    await lookLonger(view);
    await lookUpLooms(view);
    assert.equal(await view.title.innerText(), 'Attic', 'still looked up');

    await page.keyboard.type('Hallo');
    await page.keyboard.press('Backspace');
    await page.keyboard.type(' two');
    await page.keyboard.press('Enter');
    await page.keyboard.type('and you');
    await page.keyboard.press('Enter');
    await view.composer.click({ force: true });
    await page.keyboard.type('!');
    assert.equal(await view.title.innerText(), 'Attic', 'still looked up');
    assert.equal(await written(view), 'For the attic');

    await view.world('releaseRoom', CRAFTS);
    await opened(view, 'Looms');
    await eventually(() => written(view), 'Hall two\nand you\n!');
    assert.deepEqual(await sent(view), []);
    await view.ready();
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Enter');
    await eventually(() => sent(view), [[LOOMS, 'Hall two\nand you']]);
  });

  check('a room whose spaces are never heard of opens all the same', inAttic, async (view) => {
    const { page } = view;
    await opened(view, 'Attic');
    await write(view, 'For the attic');
    await lookUpLooms(view);
    await page.keyboard.type('Hallo');
    await opened(view, 'Looms');
    await eventually(() => written(view), 'Hallo');
    await view.ready();
    await page.keyboard.press('Enter');
    await eventually(() => sent(view), [[LOOMS, 'Hallo']]);
  });

  check(
    'a dialog that chooses a room gives no field before it the focus',
    inAttic,
    async (view) => {
      const { page } = view;
      await opened(view, 'Attic');
      const search = page.getByRole('textbox', { name: 'Search messages' });
      await search.click();
      await write(view, 'For the attic');
      await lookLonger(view);
      await lookUpLooms(view);
      // At a person's pace: the dialog has given the focus back.
      await page.waitForTimeout(200);
      await page.keyboard.type('Hallo');
      assert.equal(await view.title.innerText(), 'Attic', 'still looked up');
      assert.equal(await search.inputValue(), '');
      assert.equal(await written(view), 'For the attic');
      await view.world('releaseRoom', CRAFTS);
      await opened(view, 'Looms');
      await eventually(() => written(view), 'Hallo');
      assert.equal(await search.inputValue(), '');

      // The room before is gone when the dialog closes, or as good as.
      await page.keyboard.press('ControlOrMeta+k');
      await view.over.getByRole('textbox').fill('Trail');
      await eventually(async () => (await view.offered())[0]?.startsWith('Trail Notes'), true);
      await page.keyboard.press('Enter');
      await opened(view, 'Trail Notes');
      await page.waitForTimeout(200);
      await page.keyboard.type('Dear all');
      await eventually(() => written(view), 'Dear all');
      assert.equal(await search.inputValue(), '');
    }
  );

  check('a room gone before it is drawn', inAttic, async (view) => {
    const { page } = view;
    await opened(view, 'Attic');
    await write(view, 'Still');
    await lookUpLooms(view);
    await page.keyboard.type('Hallo');
    await view.world('forget', LOOMS);
    await view.world('releaseRoom', CRAFTS);
    await view.composer.waitFor({ state: 'detached' });
    await page.goBack();
    await opened(view, 'Attic');
    await view.composer.click();
    await page.keyboard.type(' here');
    await page.keyboard.press('Enter');
    await eventually(() => sent(view), [[ATTIC, 'Still here']]);
  });

  check('a room chosen as the window goes out of use', inAttic, async (view) => {
    const { page } = view;
    const show = (state) =>
      page.evaluate((value) => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value });
        document.dispatchEvent(new Event('visibilitychange'));
      }, state);
    await opened(view, 'Attic');
    await write(view, 'Still');
    await view.row('Trail Notes').click();
    await view.inUse(false);
    await show('hidden');
    await opened(view, 'Trail Notes');
    await view.row('Attic').click();
    await show('visible');
    await view.inUse(true);
    await opened(view, 'Attic');
    await view.composer.click();
    await page.keyboard.type(' here');
    await page.keyboard.press('Enter');
    await eventually(() => sent(view), [[ATTIC, 'Still here']]);
  });

  /** Robin, who was in Wren's account just before, in the same room. */
  const backToWren = {
    ...inAttic,
    start: { secondAccount: true },
    world: [['secondRooms', 'told']],
  };
  const inAccount = (view, name) =>
    eventually(() => view.page.evaluate(() => document.documentElement.dataset.account), name);
  const wasInWren = async (view) => {
    await opened(view, 'Attic');
    const home = (name) =>
      view.page
        .getByTestId('account-home')
        .and(view.page.getByLabel(`${name}: Home`))
        .click();
    await home('Wren Vale');
    await inAccount(view, '@wren:example.org');
    await view.openRoom('Attic');
    await opened(view, 'Attic');
    // Robin's Home leads to the room left there: one step from Wren's.
    await home('Robin Vale');
    await inAccount(view, '@robin:example.org');
    await opened(view, 'Attic');
  };
  /** Counts from now on what covers the app: its loading screen, drawn even once. */
  const watchForSplash = (view) =>
    view.page.evaluate(() => {
      window.splashes = 0;
      new MutationObserver(() => {
        if (document.querySelector('[data-testid="splash-brand"]')) window.splashes += 1;
      }).observe(document.body, { childList: true, subtree: true });
    });
  const splashes = (view) => view.page.evaluate(() => window.splashes);

  check('back to an account whose rooms were lost a moment ago', backToWren, async (view) => {
    const { page } = view;
    await wasInWren(view);
    await watchForSplash(view);
    await view.world('secondRooms', 'lost');
    // The page takes it in with its next frame, and asks again, in vain, after half a second.
    await page.waitForTimeout(700);
    await page.evaluate(() => window.history.back());
    await inAccount(view, '@wren:example.org');
    await opened(view, 'Attic');
    assert.equal(await splashes(view), 0, 'no loading screen');
    await view.world('secondRooms', 'told');
    await view.row('Trail Notes').click();
    await opened(view, 'Trail Notes');
  });

  check('back to an account whose cache is being cleared', backToWren, async (view) => {
    const { page } = view;
    await wasInWren(view);
    await watchForSplash(view);
    await view.world('secondRooms', 'cleared');
    await view.world('setAccountPhase', '@wren:example.org', 'restoring');
    await page.waitForTimeout(700);
    await page.evaluate(() => window.history.back());
    await page.waitForTimeout(300);
    // It runs again, and its rooms are not known yet: those from before are none.
    await view.world('setAccountPhase', '@wren:example.org', 'ready');
    await page.waitForTimeout(500);
    await inAccount(view, '@robin:example.org');
    await opened(view, 'Attic');
    await view.world('secondRooms', 'told');
    await inAccount(view, '@wren:example.org');
    await opened(view, 'Attic');
    assert.equal(await splashes(view), 0, 'no loading screen');
  });

  check('back to an account whose rooms are not there yet', backToWren, async (view) => {
    const { page } = view;
    await wasInWren(view);
    await page.addInitScript(() => {
      window.worldAtStart = [['secondRooms', 'held']];
    });
    await page.reload();
    await inAccount(view, '@robin:example.org');
    await opened(view, 'Attic');
    await watchForSplash(view);
    await page.evaluate(() => window.history.back());
    await page.waitForTimeout(500);
    await inAccount(view, '@robin:example.org');
    await opened(view, 'Attic');
    await view.world('secondRooms', 'told');
    await inAccount(view, '@wren:example.org');
    await opened(view, 'Attic');
    assert.equal(await splashes(view), 0, 'no loading screen');
  });

  check('the open room pressed again keeps its box', inAttic, async (view) => {
    const { page } = view;
    await opened(view, 'Attic');
    await write(view, 'Still ');
    await view.row('Attic').click();
    await page.keyboard.type('here');
    await eventually(() => written(view), 'Still here');
    await page.keyboard.press('Enter');
    await eventually(() => sent(view), [[ATTIC, 'Still here']]);
  });

  check('there and back at once leaves a box that works', inAttic, async (view) => {
    const { page } = view;
    await opened(view, 'Attic');
    await write(view, 'Still');
    await page.evaluate(async () => {
      const row = (name) =>
        Array.from(document.querySelectorAll('a')).find((one) => one.innerText.includes(name));
      for (const name of ['Trail Notes', 'Attic', 'Trail Notes', 'Attic']) {
        row(name).click();
        for (let step = 0; step < 100; step += 1) await null;
      }
    });
    await opened(view, 'Attic');
    await view.composer.click();
    await page.keyboard.type(' here');
    await page.keyboard.press('Enter');
    await eventually(() => sent(view), [[ATTIC, 'Still here']]);
  });

  check('a room that is not there gives the one before back', inAttic, async (view) => {
    const { page } = view;
    await opened(view, 'Attic');
    await write(view, 'Still');
    await page.evaluate(() => {
      window.location.hash = '#/home/!nowhere:example.org/';
    });
    await view.composer.waitFor({ state: 'detached' });
    await page.goBack();
    await opened(view, 'Attic');
    await view.composer.click();
    await page.keyboard.type(' here');
    await page.keyboard.press('Enter');
    await eventually(() => sent(view), [[ATTIC, 'Still here']]);
  });

  check('a reply and an edit stay with their room', { at: '/home/' }, async (view) => {
    const { page } = view;
    await view.openRoom('Harbor Plans');
    await opened(view, 'Harbor Plans');
    await view.press('High tide is at noon', 'Reply');
    await view.button('Cancel reply').waitFor();
    await view.ready();
    await page.keyboard.type('Then we wait');
    await view.act('See you at the pier', 'Edit Message');
    const edit = page.locator('[data-slate-editor]:not([data-editable-name])');
    await edit.waitFor();
    await edit.click();
    assert.ok(await overrun(view, pressRow, 'Trail Notes'));
    await opened(view, 'Trail Notes');
    assert.equal(await view.button('Cancel reply').count(), 0);
    await view.openRoom('Harbor Plans');
    await opened(view, 'Harbor Plans');
    await view.button('Cancel reply').waitFor();
    await eventually(() => written(view), 'Then we wait');
    assert.deepEqual(await sent(view), []);
    assert.deepEqual(await view.asked('timeline.edit'), []);
  });

  check('a thread keeps what is written in it', { at: '/home/' }, async (view) => {
    const { page } = view;
    await view.openRoom('Harbor Plans');
    await opened(view, 'Harbor Plans');
    await view.act('High tide is at noon', 'Reply in Thread');
    await view.ready();
    await page.keyboard.type('In the thread');
    await eventually(() => written(view), 'In the thread');
    assert.ok(await overrun(view, pressRow, 'Trail Notes'));
    await opened(view, 'Trail Notes');
    assert.equal(await written(view), '');
    await view.openRoom('Harbor Plans');
    await opened(view, 'Harbor Plans');
    await eventually(() => written(view), 'In the thread');
    assert.deepEqual(await sent(view), []);
  });

  check('a file picked for a room goes to that room', inAttic, async (view) => {
    const { page } = view;
    await opened(view, 'Attic');
    const asked = page.waitForEvent('filechooser');
    await view.button('Attach').click();
    const chooser = await asked;
    await view.row('Trail Notes').click();
    await opened(view, 'Trail Notes');
    await chooser
      .setFiles({ name: 'beams.txt', mimeType: 'text/plain', buffer: Buffer.from('oak') })
      .catch(() => undefined);
    assert.equal(await page.getByText('beams.txt').count(), 0);
    await view.openRoom('Attic');
    await opened(view, 'Attic');
    await page.getByText('beams.txt').waitFor();
    assert.deepEqual(await view.asked('timeline.sendAttachment'), []);
  });

  check(
    'a word being composed is kept once',
    { ...inAttic, chromium: 'an input method' },
    async (view) => {
      const cdp = await view.context.newCDPSession(view.page);
      await opened(view, 'Attic');
      await view.composer.click();
      await cdp.send('Input.imeSetComposition', {
        text: 'にほん',
        selectionStart: 3,
        selectionEnd: 3,
      });
      await eventually(() => written(view), 'にほん');
      await view.row('Trail Notes').click();
      await opened(view, 'Trail Notes');
      assert.equal(await written(view), '');
      await view.openRoom('Attic');
      await opened(view, 'Attic');
      await eventually(() => written(view), 'にほん');
      assert.deepEqual(await sent(view), []);
    }
  );

  check(
    "a phone's keyboard does not come back in the next room",
    { ...inAttic, phone: true },
    async (view) => {
      const { page } = view;
      await opened(view, 'Attic');
      await view.composer.tap();
      await page.keyboard.insertText('For the attic');
      await page.evaluate(() => {
        /** @type {any} */ (window).focused = 0;
        window.addEventListener('focusin', ({ target }) => {
          if (target instanceof HTMLElement && target.isContentEditable)
            /** @type {any} */ (window).focused += 1;
        });
      });
      assert.ok(await overrun(view, pressRow, 'Trail Notes'));
      await opened(view, 'Trail Notes');
      assert.equal(await written(view), '');
      assert.equal(await page.evaluate(() => /** @type {any} */ (window).focused), 0);
      assert.deepEqual(await sent(view), []);
      await view.composer.tap();
      await page.keyboard.insertText('For the trail');
      await view.button('Send').tap();
      await eventually(() => sent(view), [[TRAIL, 'For the trail']]);
    }
  );
});
