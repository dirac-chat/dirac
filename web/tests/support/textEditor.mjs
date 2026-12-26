// What the text editor's suites share: the message box on its harness page
// (`text-editor.html`), opened as a computer, a phone or a tablet shows it,
// and the ways a person writes in it and looks at it.

import assert from 'node:assert/strict';
import { isChromium, openHarnessBrowser } from './harnessBrowser.mjs';

const ANDROID =
  'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36';
const ANDROID_TABLET =
  'Mozilla/5.0 (Linux; Android 14; Pixel Tablet) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

/** The windows the box is looked at in. */
export const DEVICES = {
  computer: { viewport: { width: 1280, height: 800 } },
  phone: {
    viewport: { width: 390, height: 780 },
    hasTouch: true,
    isMobile: true,
    userAgent: ANDROID,
  },
  tablet: {
    viewport: { width: 800, height: 1280 },
    hasTouch: true,
    isMobile: true,
    userAgent: ANDROID_TABLET,
  },
};

/** Waits until `read` gives a value that `expected` deep-equals. */
export const eventually = async (read, expected, what = 'in the end') => {
  const until = Date.now() + 5000;
  for (;;) {
    const value = await read();
    try {
      assert.deepEqual(value, expected, what);
      return;
    } catch (error) {
      if (Date.now() > until) throw error;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
  }
};

/** Everything a check does with one open message box. */
export class TextEditor {
  constructor(context, page) {
    this.context = context;
    this.page = page;
    this.errors = [];
    page.on('pageerror', (error) => this.errors.push(error.message));
    /** Where a message is written. */
    this.field = page.locator('[data-slate-editor]');
    /** The list of suggestions, when one is open. */
    this.menu = page.locator('[data-autocomplete-menu]');
    /** Menus and tooltips: what is laid over the page. */
    this.over = page.locator('#portalContainer');
  }

  button(name) {
    return this.page.getByRole('button', { name, exact: true });
  }

  /** Runs one of the page's own helpers: `call('holds')`. */
  call(name, ...args) {
    return this.page.evaluate(({ method, given }) => window.textEditor[method](...given), {
      method: name,
      given: args,
    });
  }

  /** What the box holds, block by block: `[['p', 'Hello'], ['ul', 'one', 'two']]`. */
  holds() {
    return this.call('holds');
  }

  /** Waits until the box holds this. */
  async has(expected, what) {
    await eventually(() => this.holds(), expected, what ?? 'what the box holds');
  }

  /** The words the page shows in the box, whatever the editor holds. */
  shownText() {
    return this.field.evaluate((element) =>
      Array.from(element.querySelectorAll('[data-slate-leaf], [data-slate-void]'))
        .filter((part) => !part.parentElement.closest('[data-slate-void]'))
        .filter((part) => !part.querySelector('[data-slate-placeholder]'))
        .map((part) => part.textContent)
        .join('')
        .replaceAll('\uFEFF', '')
        .trim()
    );
  }

  /** Fills the box, with the caret at `offset` of the text at `path`, or at its end. */
  async fill(blocks, path, offset = 0) {
    if ((await this.menu.count()) > 0) {
      await this.press('Escape');
      await this.offersNothing();
    }
    await this.call('fill', blocks, ...(path ? [{ path, offset }] : []));
    await this.focused();
    // The page shows the caret there a moment after the editor has it.
    await this.drawn();
  }

  /** Waits for what was changed to be drawn. */
  async drawn() {
    await this.page.evaluate(
      () =>
        new Promise((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(resolve));
        })
    );
  }

  /** Where the caret is: `[block, line, ..., character]`. */
  async caret() {
    const { anchor, focus } = await this.call('selection');
    assert.deepEqual(anchor, focus, 'nothing is selected');
    return [...anchor.path, anchor.offset];
  }

  async press(...keys) {
    for (const key of keys) await this.page.keyboard.press(key);
  }

  async type(text) {
    await this.page.keyboard.type(text);
  }

  /** Whether what is typed goes into the box. */
  hasFocus() {
    return this.field.evaluate((element) => element === document.activeElement);
  }

  async focused() {
    await eventually(() => this.hasFocus(), true, 'the box has the focus');
  }

  /** The name of what has the focus, as it is read out. */
  focus() {
    return this.page.evaluate(() => {
      const active = document.activeElement;
      return active?.getAttribute('aria-label') ?? active?.innerText?.split('\n')[0] ?? '';
    });
  }

  /** The rows of the open suggestions: their lines of words. */
  async rows() {
    return this.menu.getByRole('button').evaluateAll((all) =>
      all.map((one) => {
        // Each line of words is in an element of its own.
        const lines = Array.from(one.querySelectorAll('*'))
          .filter(({ childElementCount }) => childElementCount === 0)
          .map(({ textContent }) => textContent.trim());
        return lines.filter((line) => line !== '');
      })
    );
  }

  /** The name of each row: its first line of words, past an emoji or a letter for a picture. */
  async names() {
    return (await this.rows()).map((lines) => lines.find((line) => /[\p{L}\p{N}]{2}/u.test(line)));
  }

  /** The words over the suggestions, or nothing when none are open. */
  async heading() {
    if ((await this.menu.count()) === 0) return undefined;
    return this.menu.locator('header').innerText();
  }

  async offers(heading) {
    await eventually(() => this.heading(), heading, `the suggestions are ${heading}`);
  }

  async offersNothing() {
    await eventually(() => this.menu.count(), 0, 'no suggestions are open');
  }

  /** The contents of the messages sent, once there are `count`. */
  async sent(count) {
    await eventually(async () => (await this.call('sent')).length, count, 'messages sent');
    return this.call('sent');
  }

  /** The settings stored on the device. */
  stored() {
    return this.page.evaluate(() => JSON.parse(localStorage.getItem('settings') ?? '{}'));
  }

  /** Nothing went wrong unseen: no page error, nothing the mock did not answer. */
  async finish() {
    assert.deepEqual(this.errors, [], 'page errors');
    assert.deepEqual(await this.page.evaluate(() => window.mockBackend.unhandled()), []);
  }
}

/**
 * Runs a suite's checks one after another, each on a new page, and closes the
 * browser. The suite fails if one of them does, after the others ran too.
 * A check whose options name what it needs of Chromium is left out in other
 * browsers, and says so. `TEXT_EDITOR_ONLY` runs only the checks whose name
 * contains it.
 *
 * @param {(check: (name: string, options: {
 *   device?: keyof typeof DEVICES, view?: string, theme?: 'dark' | 'light', few?: boolean,
 *   threshold?: boolean, settings?: object, screen?: object, platform?: string,
 *   chromium?: string,
 * }, run: (editor: TextEditor) => Promise<void>) => void) => void} define
 */
export async function textEditorSuite(define) {
  const base = process.env.TEXT_EDITOR_TEST_URL ?? 'http://127.0.0.1:8099';
  const only = process.env.TEXT_EDITOR_ONLY;
  const browser = await openHarnessBrowser(process.env.TEXT_EDITOR_TEST_BROWSER ?? 'msedge');
  const checks = [];
  define((name, options, run) => checks.push({ name, options, run }));
  const failed = [];
  try {
    for (const { name, options, run } of checks) {
      if (only && !name.includes(only)) continue;
      if (options.chromium && !isChromium(browser)) {
        console.log(`SKIP ${name}: it needs ${options.chromium}`);
        continue;
      }
      const { device = 'computer', view = 'room', theme = 'dark', settings, platform } = options;
      const context = await browser.newContext({
        ...DEVICES[device],
        locale: 'en-US',
        ...options.screen,
      });
      context.setDefaultTimeout(10_000);
      if (settings) {
        await context.addInitScript((stored) => {
          // Only a new page gets them: a reload finds what was stored since.
          if (localStorage.getItem('settings') === null) {
            localStorage.setItem('settings', JSON.stringify(stored));
          }
        }, settings);
      }
      if (platform) {
        await context.addInitScript((value) => {
          Object.defineProperty(navigator, 'platform', { get: () => value });
        }, platform);
      }
      const page = await context.newPage();
      const editor = new TextEditor(context, page);
      const started = Date.now();
      const query = new URLSearchParams({
        view,
        theme,
        ...(options.few ? { few: '' } : {}),
        ...(options.threshold ? { threshold: '' } : {}),
      });
      try {
        await page.goto(`${base}/tests/text-editor.html?${query}`);
        await page.locator('#root input, [data-slate-editor]').first().waitFor();
        await run(editor);
        await editor.finish();
      } catch (error) {
        failed.push(name);
        console.error(`FAIL ${name}`, error);
      }
      await context.close();
      if (failed.at(-1) !== name) console.log(`PASS ${name} (${Date.now() - started} ms)`);
    }
  } finally {
    await browser.close();
  }
  if (failed.length > 0) throw new Error(`Failed: ${failed.join('; ')}`);
}
