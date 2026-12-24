// The message box is drawn again at any moment while a room loads. A click
// into it must leave a caret, whichever moment that is: a field that has the
// focus and no caret drops every key. What is selected in it stays selected.
// Chrome tells of a new caret early enough for most of this: the checks need
// `EDITOR_TEST_BROWSER` webkit and firefox to say much.
import assert from 'node:assert/strict';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';

const browserName = process.env.EDITOR_TEST_BROWSER ?? process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = await openHarnessBrowser(browserName);
const base = process.env.EDITOR_TEST_URL ?? process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8082';
const errors = [];
const failures = [];

/** Runs `part` on a page of its own, with a message box nobody has been in. */
const check = async (what, part) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  try {
    await page.goto(`${base}/tests/editor.html`);
    await page.waitForFunction(() => window.editorTests);
    await part(page, page.locator('[data-slate-editor]'));
    console.log(`ok  ${what}`);
  } catch (error) {
    failures.push(what);
    console.log(`NOT ${what}: ${error.message}`);
  } finally {
    await context.close();
  }
};
const holds = async (page, text) => {
  await page
    .waitForFunction((expected) => window.editorTests.snapshot().text === expected, text, {
      timeout: 3000,
    })
    .catch(() => undefined);
  assert.equal(await page.evaluate(() => window.editorTests.snapshot().text), text);
};

try {
  // The browser tells of a new caret a moment after it is there. This draws
  // the field again in between.
  await check(
    'a caret not told of yet stays when the field is drawn again',
    async (page, field) => {
      await field.evaluate((element) => {
        element.focus();
        window.getSelection().collapse(element.querySelector('[data-slate-node="text"]'), 0);
        window.editorTests.redraw();
      });
      await page.keyboard.type('one two');
      await holds(page, 'one two');
    }
  );

  for (const type of ['mousedown', 'focusin', 'mouseup', 'click', 'selectionchange']) {
    await check(
      `a click types when the field is drawn again at its ${type}`,
      async (page, field) => {
        await page.evaluate((name) => {
          // The selection changes again as the field is typed in.
          document.addEventListener(name, () => window.editorTests.redraw(), { once: true });
        }, type);
        await field.click();
        await page.keyboard.type('one two');
        await holds(page, 'one two');
      }
    );
  }

  // The same for a selection in a field that had a caret: the old one came
  // back, and what followed went to it.
  await check('all that is selected goes when the field is drawn again', async (page, field) => {
    await field.click();
    await page.keyboard.type('one two');
    await holds(page, 'one two');
    await page.waitForTimeout(200);
    await field.evaluate((element) => {
      window.getSelection().selectAllChildren(element);
      window.editorTests.redraw();
    });
    await page.keyboard.press('Backspace');
    await holds(page, '');
  });

  await check('a caret moved stays there when the field is drawn again', async (page, field) => {
    await field.click();
    await page.keyboard.type('one two');
    await holds(page, 'one two');
    await page.waitForTimeout(200);
    await field.evaluate((element) => {
      const text = document.createTreeWalker(element, NodeFilter.SHOW_TEXT).nextNode();
      window.getSelection().collapse(text, 3);
      window.editorTests.redraw();
    });
    await page.keyboard.type(' and');
    await holds(page, 'one and two');
  });

  await check('a caret the app moved stays there too', async (page, field) => {
    await field.click();
    await page.keyboard.type('one two');
    await holds(page, 'one two');
    await page.evaluate(() => {
      window.editorTests.reset('three four', 5);
      window.editorTests.redraw();
      window.editorTests.redraw();
    });
    await page.keyboard.type(' and');
    await holds(page, 'three and four');
  });

  await check('a caret taken away on purpose goes', async (page, field) => {
    await field.click();
    await page.keyboard.type('one');
    await holds(page, 'one');
    await page.evaluate(() => window.editorTests.deselect());
    await page.waitForFunction(() => window.getSelection().rangeCount === 0);
    await page.evaluate(() => window.editorTests.redraw());
    assert.equal(await page.evaluate(() => window.editorTests.snapshot().selection), null);
  });

  // WebKit can name a place beyond the end of a text that was just cut short,
  // as when something other than a key changes it. Made up here for every browser.
  const nameBeyond = (page) =>
    page.evaluate(() => {
      const names = ['anchorOffset', 'focusOffset'];
      const real = names.map((name) => Object.getOwnPropertyDescriptor(Selection.prototype, name));
      names.forEach((name) =>
        Object.defineProperty(Selection.prototype, name, { configurable: true, get: () => 99 })
      );
      window.nameRightly = () =>
        names.forEach((name, i) => Object.defineProperty(Selection.prototype, name, real[i]));
    });
  const nameRightly = async (page) => {
    await page.waitForTimeout(200);
    await page.evaluate(() => window.nameRightly());
  };
  await check('a selection beyond the end of its text harms nothing', async (page, field) => {
    await field.click();
    await page.keyboard.type('one two');
    await holds(page, 'one two');
    await page.waitForTimeout(200);
    await nameBeyond(page);
    await page.evaluate(() => {
      window.editorTests.redraw();
      document.dispatchEvent(new Event('selectionchange'));
    });
    await nameRightly(page);
    await page.keyboard.type(' and');
    await holds(page, 'one two and');
  });

  await check('a click beyond the end of its text types at the end', async (page, field) => {
    await page.evaluate(() => {
      window.editorTests.reset('one two');
      window.editorTests.deselect();
      window.editorTests.redraw();
    });
    await nameBeyond(page);
    await field.evaluate((element) => {
      element.focus();
      const text = document.createTreeWalker(element, NodeFilter.SHOW_TEXT).nextNode();
      window.getSelection().collapse(text, 2);
      window.editorTests.redraw();
    });
    await nameRightly(page);
    await page.keyboard.type(' and');
    await holds(page, 'one two and');
  });

  await check('a key meant for a place beyond the text is typed', async (page, field) => {
    await field.click();
    await page.keyboard.type('one two');
    await holds(page, 'one two');
    await page.evaluate(() => {
      const real = InputEvent.prototype.getTargetRanges;
      InputEvent.prototype.getTargetRanges = function beyond() {
        return real
          .call(this)
          .map(
            ({ startContainer, endContainer }) =>
              new StaticRange({ startContainer, startOffset: 99, endContainer, endOffset: 99 })
          );
      };
    });
    await page.keyboard.type(' and');
    await holds(page, 'one two and');
  });

  assert.deepEqual(errors, []);
  assert.deepEqual(failures, []);
} finally {
  await browser.close();
}
