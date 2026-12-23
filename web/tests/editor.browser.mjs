// Uses the real composer with synthetic IME events, not a Samsung keyboard emulator.
import assert from 'node:assert/strict';
import { isChromium, openHarnessBrowser } from './support/harnessBrowser.mjs';

const browserName = process.env.EDITOR_TEST_BROWSER ?? process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = await openHarnessBrowser(browserName);
const base = process.env.EDITOR_TEST_URL ?? process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8082';
const errors = [];
try {
  // The Android input path uses Chromium's DevTools protocol for composition.
  for (const android of browserName === 'webkit' ? [false] : [false, true]) {
    const context = await browser.newContext(
      android
        ? {
            userAgent:
              'Mozilla/5.0 (Linux; Android 13; SM-S901U) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
            viewport: { width: 390, height: 844 },
            isMobile: true,
            hasTouch: true,
          }
        : {}
    );
    const page = await context.newPage();
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(`${base}/tests/editor.html`);
    await page.waitForFunction(() => window.editorTests);
    assert.equal(await page.evaluate(() => window.editorTests.android), android);
    const editable = page.locator('[data-slate-editor]');
    const snapshot = () => page.evaluate(() => window.editorTests.snapshot());
    const reset = async (text, offset = text.length) => {
      await page.evaluate(({ text, offset }) => window.editorTests.reset(text, offset), {
        text,
        offset,
      });
      await editable.click();
      await page.evaluate(() => window.editorTests.focus());
    };
    const assertCaret = async (text) => {
      await page.waitForFunction((expected) => {
        const state = window.editorTests.snapshot();
        return state.text === expected && state.selection?.anchor.offset === expected.length;
      }, text);
      const state = await snapshot();
      assert.deepEqual(state.selection.anchor, { path: [0, 0], offset: text.length });
      assert.deepEqual(state.selection.anchor, state.selection.focus);
    };

    await reset('Hello');
    await page.keyboard.insertText(' world');
    await assertCaret('Hello world');

    // Accept a suggestion through the real menu without blurring the composer.
    await reset('@ali');
    await editable.evaluate((element) => {
      window.autocompleteBlurs = 0;
      element.addEventListener('blur', () => {
        window.autocompleteBlurs += 1;
      });
    });
    await page.evaluate(() => window.editorTests.openAutocomplete());
    const suggestion = page.getByRole('button', { name: 'Alice', exact: true });
    if (android) await suggestion.tap();
    else await suggestion.click();
    await page.waitForFunction(() => !document.querySelector('button'));
    assert.equal(await page.evaluate(() => window.autocompleteBlurs), 0);
    assert.equal(await editable.evaluate((element) => element === document.activeElement), true);
    await page.keyboard.insertText('hello');
    await page.waitForFunction(() => window.editorTests.snapshot().text === ' hello');
    // Slate changes its model at once and the page a render later.
    await page.waitForFunction(() => document.querySelectorAll('[data-slate-void]').length === 1);

    // Keyboard users can still focus a suggestion and accept it with Enter.
    await reset('@ali');
    await page.evaluate(() => window.editorTests.openAutocomplete());
    await suggestion.waitFor();
    await page.keyboard.press('ArrowDown');
    await suggestion.evaluate((element) => {
      if (element !== document.activeElement) throw new Error('Suggestion did not receive focus');
    });
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => !document.querySelector('button'));
    await page.waitForFunction(() => document.activeElement?.hasAttribute('data-slate-editor'));
    assert.equal(await editable.evaluate((element) => element === document.activeElement), true);
    await page.keyboard.insertText('hello');
    await page.waitForFunction(() => window.editorTests.snapshot().text === ' hello');

    // App shortcuts and submit callbacks must not act on IME-owned key events.
    for (const event of /** @type {{ key: string, keyCode: number, ctrlKey?: boolean, isComposing: boolean }[]} */ ([
      { key: 'Enter', keyCode: 13, isComposing: true },
      { key: 'Enter', keyCode: 229, isComposing: false },
      { key: 'b', keyCode: 66, ctrlKey: true, isComposing: true },
    ])) {
      await reset('Hello');
      const allowed = await editable.evaluate(
        (element, init) =>
          element.dispatchEvent(
            new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
          ),
        event
      );
      assert.equal(allowed, true);
      const state = await snapshot();
      assert.equal(state.text, 'Hello');
      assert.equal(state.keyDowns, 0);
      assert.ok(!state.marks?.bold);
    }

    // A normal formatting shortcut still works after composition.
    await reset('Hello');
    await page.keyboard.press('Control+b');
    assert.equal((await snapshot()).marks.bold, true);
    await page.keyboard.press('Control+b');

    await reset('Hello');
    await page.evaluate(() => window.editorTests.insertEmoji());
    await page.waitForFunction(() => document.querySelectorAll('[data-slate-void]').length === 1);
    assert.equal(
      await editable.locator('[data-slate-spacer]').evaluate((el) => el.isContentEditable),
      true
    );
    await page.keyboard.press('Backspace');
    await page.waitForFunction(() => !document.querySelector('[data-slate-void]'));
    await assertCaret('Hello');

    if (!android) {
      // Opening a context menu on a selected ping must preserve Copy/Cut's range.
      await reset('Hello');
      await page.evaluate(() => window.editorTests.insertMention());
      await page.waitForFunction(() => document.querySelectorAll('[data-slate-void]').length === 1);
      await page.keyboard.press('Control+a');
      await page.waitForFunction(() => {
        const { anchor, focus } = window.editorTests.snapshot().selection;
        return anchor.path.join() === '0,0' && anchor.offset === 0 && focus.path.join() === '0,2';
      });
      const selectedRange = (await snapshot()).selection;
      await editable
        .locator('[data-slate-void] [contenteditable="false"]')
        .click({ button: 'right' });
      assert.deepEqual((await snapshot()).selection, selectedRange);
    }

    // Mention spacers must remain editable, including beside another mention.
    // Focus alone cannot detect Android detaching the real soft keyboard.
    for (const prefix of ['', 'Hello']) {
      await reset(prefix);
      await page.evaluate(() => {
        window.editorTests.insertMention();
        window.editorTests.insertMention();
      });
      await page.waitForFunction(() => document.querySelectorAll('[data-slate-void]').length === 2);
      const mentions = editable.locator('[data-slate-void]');
      assert.equal(await mentions.count(), 2);
      assert.equal(
        await mentions
          .first()
          .locator('[data-slate-spacer]')
          .evaluate((el) => el.isContentEditable),
        true
      );
      // A tap should place the caret after the mention instead of selecting it.
      if (android) {
        await mentions.first().locator('[contenteditable="false"]').tap();
        await page.waitForFunction(() => {
          const { anchor, focus } = window.editorTests.snapshot().selection;
          return anchor.path.join() === '0,2' && focus.path.join() === '0,2';
        });
        await mentions.last().locator('[contenteditable="false"]').tap();
      }
      await page.keyboard.press('Backspace');
      await page.waitForFunction(() => document.querySelectorAll('[data-slate-void]').length === 1);
      assert.equal(await editable.evaluate((el) => el === document.activeElement), true);
      assert.equal(
        await page.evaluate(() => window.getSelection().anchorNode.parentElement.isContentEditable),
        true
      );
      await page.keyboard.press('Backspace');
      await page.waitForFunction(() => !document.querySelector('[data-slate-void]'));
      await assertCaret(prefix);
      await page.keyboard.insertText('!');
      await assertCaret(`${prefix}!`);
    }

    if (android) {
      // The inline board blurs the composer. Token taps must update its Slate
      // insertion point without refocusing it (which starts RoomInput's close
      // timer). Search focus must survive too. Chromium has no real soft IME.
      for (const token of ['insertEmoji', 'insertMention']) {
        for (const searching of [false, true]) {
          await reset('Hello');
          await page.evaluate((insert) => {
            window.editorTests[insert]();
            window.editorTests[insert]();
          }, token);
          await page.waitForFunction(
            () => document.querySelectorAll('[data-slate-void]').length === 2
          );
          await page.evaluate(() => window.editorTests.openInlineEmoji());
          const search = page.getByRole('textbox', { name: 'Search emoji' });
          await search.waitFor();
          if (searching) await search.tap();
          await editable.evaluate((element) => {
            window.tokenTapFocuses = 0;
            element.addEventListener('focus', () => {
              window.tokenTapFocuses += 1;
            });
          });
          await editable.locator('[data-slate-void] [contenteditable="false"]').first().tap();
          await page.waitForFunction(() => {
            const { anchor, focus } = window.editorTests.snapshot().selection;
            return (
              anchor.path.join() === '0,2' &&
              anchor.offset === 0 &&
              focus.path.join() === '0,2' &&
              focus.offset === 0
            );
          });
          assert.equal(await page.evaluate(() => window.tokenTapFocuses), 0);
          assert.equal(await editable.evaluate((el) => el === document.activeElement), false);
          if (searching) {
            assert.equal(await search.evaluate((el) => el === document.activeElement), true);
          }
          // A board pick must insert at the new point, between the two tokens.
          await page.evaluate(() => window.editorTests.insertEmoji());
          await page.waitForFunction(
            () => document.querySelectorAll('[data-slate-void]').length === 3
          );
          assert.deepEqual((await snapshot()).selection.anchor, { path: [0, 4], offset: 0 });
          await page.evaluate(() => window.editorTests.closeInlineEmoji());
          await search.waitFor({ state: 'detached' });
          // Once the board closes, tapping a token should focus normally again.
          await editable.locator('[data-slate-void] [contenteditable="false"]').first().tap();
          assert.equal(await editable.evaluate((el) => el === document.activeElement), true);
        }
      }

      await reset('Cant');
      // Emulate an autocorrect replacement with the DOM caret left at word start.
      // Slate must place it after the replacement before the next letter arrives.
      await editable.evaluate((element) => {
        const leaf = /** @type {Text} */ (element.querySelector('[data-slate-string]').firstChild);
        const range = new StaticRange({
          startContainer: leaf,
          startOffset: 0,
          endContainer: leaf,
          endOffset: 4,
        });
        element.dispatchEvent(
          new InputEvent('beforeinput', {
            bubbles: true,
            inputType: 'insertReplacementText',
            data: "Can't ",
            targetRanges: [range],
          })
        );
        leaf.replaceData(0, 4, "Can't ");
        window.getSelection().collapse(leaf, 0);
        element.dispatchEvent(
          new InputEvent('input', {
            bubbles: true,
            inputType: 'insertReplacementText',
            data: "Can't ",
          })
        );
      });
      await assertCaret("Can't ");
      await page.keyboard.insertText('wait');
      await assertCaret("Can't wait");

      await reset('Hello');
      assert.equal(await page.evaluate(() => window.editorTests.insertWithStaleSelection()), false);
      await assertCaret('Hello!');

      // Real Chromium composition events exercise the Android empty-leaf path.
      // This does not emulate Samsung's keyboard event ordering.
      if (isChromium(browser)) {
        await reset('');
        const cdp = await context.newCDPSession(page);
        await cdp.send('Input.imeSetComposition', {
          text: 'ㅇ',
          selectionStart: 1,
          selectionEnd: 1,
        });
        await cdp.send('Input.imeSetComposition', {
          text: '안녕',
          selectionStart: 2,
          selectionEnd: 2,
        });
        await cdp.send('Input.insertText', { text: '안녕' });
        await assertCaret('안녕');
        await page.keyboard.insertText(' ');
        await assertCaret('안녕 ');
        await cdp.detach();
      } else console.log('SKIP a word being composed: it needs Chromium');
    }
    // A picture's viewer over the composer. On touch it holds the focus:
    // a text field behind it would bring up the keyboard over it.
    const viewer = page.getByRole('dialog');
    const picture = page.getByRole('img', { name: 'Harbor at dusk', exact: true });
    const holder = () =>
      page.evaluate(() => {
        const active = document.activeElement;
        if (active?.closest('[data-slate-editor]')) return 'composer';
        if (active?.closest('[role="dialog"]')) {
          return active.getAttribute('aria-label') === 'Caption' ? 'caption' : 'viewer';
        }
        return active?.getAttribute('alt') ?? active?.tagName ?? 'none';
      });
    const closeViewer = async () => {
      await page.keyboard.press('Escape');
      await viewer.waitFor({ state: 'detached' });
    };
    if (android) {
      await reset('Hello');
      assert.equal(await holder(), 'composer');
      await page.evaluate(() => window.editorTests.openViewer());
      await viewer.waitFor();
      assert.equal(await holder(), 'viewer', 'the composer kept the focus under the viewer');
      await page.evaluate(() => window.editorTests.focusLater());
      await page.waitForTimeout(400);
      assert.equal(await holder(), 'viewer', 'a late focus call reached the composer');
      await page.getByRole('textbox', { name: 'Caption' }).tap();
      assert.equal(await holder(), 'caption', 'a field in the viewer did not take the focus');
      await closeViewer();
      await page.waitForTimeout(300);
      assert.notEqual(await holder(), 'composer', 'closing the viewer focused the composer');
      await reset('Hi');
      assert.equal(await holder(), 'composer', 'the composer no longer takes the focus');

      // A word still being composed when the picture is tapped: the input
      // method commits it as the composer loses the focus, and nothing may
      // take the focus back.
      if (isChromium(browser)) {
        const cdp = await context.newCDPSession(page);
        await reset('');
        await cdp.send('Input.imeSetComposition', {
          text: 'harb',
          selectionStart: 4,
          selectionEnd: 4,
        });
        await picture.tap();
        await viewer.waitFor();
        await page.waitForTimeout(500);
        assert.notEqual(await holder(), 'composer', 'the composer took the focus back');
        await cdp.detach();
        await closeViewer();
      }
    } else {
      // Elsewhere the view takes the focus, for its text field, and gives it
      // back to where it was: the composer, or the picture that opened it.
      // Opened by itself while somebody writes, it starts at the view itself.
      await reset('Hello');
      await page.evaluate(() => window.editorTests.openViewer());
      await viewer.waitFor();
      assert.equal(await holder(), 'viewer');
      await closeViewer();
      await page.waitForTimeout(100);
      assert.equal(await holder(), 'composer');
      await picture.click();
      await viewer.waitFor();
      assert.equal(await holder(), 'caption');
      await closeViewer();
      await page.waitForTimeout(100);
      assert.equal(await holder(), 'Harbor at dusk');
    }
    console.log(`Viewer focus checks passed (${android ? 'touch' : 'desktop'}).`);
    console.log(`Composer checks passed (${android ? 'Android input path' : 'desktop'}).`);
    await context.close();
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
