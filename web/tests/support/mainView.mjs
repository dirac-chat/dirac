// What the main view's suites share: the whole app on its harness page
// (`main-view.html`), opened as a computer or a phone shows it, and the ways
// a person looks at it. Suites name things by what is seen or read out; the
// few places that have neither are found by their test ID, here only.

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { webkit } from 'playwright-core';
import { listen } from './controls.mjs';
import { isChromium, openHarnessBrowser, openProfile } from './harnessBrowser.mjs';
import { sound } from './mediaFiles.mjs';

/** When the world of the main view takes place: a Wednesday afternoon. */
export const NOW = Date.UTC(2031, 4, 14, 15, 0, 0);

const ON_MAC = process.platform === 'darwin';
/** Whether the suite runs in WebKit on a Mac, where a button is used as in Safari. */
export const LIKE_SAFARI = ON_MAC && process.env.MAIN_VIEW_TEST_BROWSER === 'webkit';
/**
 * The key that goes on to the next control, whatever it is. Safari stops with
 * Tab alone only in text fields, unless the system's keyboard navigation is on;
 * with Option it stops at buttons too.
 */
export const TAB = LIKE_SAFARI ? 'Alt+Tab' : 'Tab';
/** The key to the end of a line. On a Mac, End scrolls and leaves the caret where it is. */
export const LINE_END = ON_MAC ? 'Meta+ArrowRight' : 'End';

const DESKTOP = { viewport: { width: 1280, height: 800 } };
const PHONE = {
  viewport: { width: 390, height: 780 },
  hasTouch: true,
  isMobile: true,
  userAgent:
    'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36',
};

/** The page's clock runs from `NOW` on, at its usual pace. */
const startClock = (now) => {
  const Real = Date;
  const ahead = now - Real.now();
  const time = () => Real.now() + ahead;
  window.Date = new Proxy(Real, {
    construct: (target, args) => Reflect.construct(target, args.length === 0 ? [time()] : args),
    get: (target, key) => (key === 'now' ? time : Reflect.get(target, key)),
  });
};

/**
 * What the page copies stays in the page (`window.copied`): the clipboard is
 * the whole browser's, which the suites running beside this one use too.
 */
const keepCopies = () => {
  const { clipboard } = navigator;
  if (!clipboard) return;
  clipboard.writeText = async (text) => {
    window.copied = text;
  };
  clipboard.write = async ([item]) => {
    const blob = await item.getType('text/plain');
    window.copied = await blob.text();
  };
};

/**
 * The largest gap from top to bottom, in pixels, in which the outermost dialog
 * frame around `locator` shows no words, field, picture or button.
 */
export const largestGap = (locator) =>
  locator.evaluate((element) => {
    let frame = element;
    for (let near = element; near; near = near.parentElement)
      if (near.matches('[data-dialog-frame], [data-mobile-fullscreen]')) frame = near;
    const { top, bottom } = frame.getBoundingClientRect();
    const boxes = [...frame.querySelectorAll('button, input, textarea, svg, img')].map((one) =>
      one.getBoundingClientRect()
    );
    const words = document.createTreeWalker(frame, NodeFilter.SHOW_TEXT);
    while (words.nextNode()) {
      if (!words.currentNode.textContent?.trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(words.currentNode);
      boxes.push(...range.getClientRects());
    }
    const shown = boxes
      // The title for screen readers is one pixel high.
      .filter((one) => one.height > 2 && one.bottom > top && one.top < bottom)
      .sort((one, other) => one.top - other.top);
    let [end, gap] = [top, 0];
    shown.forEach((one) => {
      gap = Math.max(gap, one.top - end);
      end = Math.max(end, one.bottom);
    });
    return Math.round(Math.max(gap, bottom - end));
  });

/** Waits until `read` gives a value that `expected` deep-equals. */
export const eventually = async (read, expected, what = 'in the end', patience = 15_000) => {
  const until = Date.now() + patience;
  for (;;) {
    const value = await read();
    try {
      assert.deepEqual(value, expected, what);
      return;
    } catch (error) {
      if (Date.now() > until) throw error;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 25);
    });
  }
};

/** Everything a check does with one open app. */
class MainView {
  constructor(context, page) {
    this.context = context;
    this.page = page;
    this.errors = [];
    /** The pictures the homeserver has, by the last part of their `mxc:` address. */
    this.pictures = {};
    /** Those the app asked it for, each with how large. */
    this.fetched = [];
    /** The browser ends and starts again, with what the last page wrote for the next. */
    this.startAgain = async (_carry) => /** @type {MainView} */ (this);
    page.on('pageerror', (error) => this.errors.push(error.message));
    /** The open room's messages, and what stands between them. */
    this.timeline = page.getByTestId('timeline');
    /** The room kept above the loaded messages for older ones. */
    this.olderPlace = this.timeline.locator('[data-older-placeholders]');
    /** The room's name above its messages. */
    this.title = page.getByTestId('room-title');
    /** Menus, dialogs, tooltips: what is laid over the page. */
    this.over = page.locator('#portalContainer');
    /** Where a message is written. */
    this.composer = page.locator('[data-editable-name="RoomInput"]');
  }

  button(name, options = {}) {
    return this.page.getByRole('button', { name, exact: true, ...options });
  }

  link(name, options = {}) {
    return this.page.getByRole('link', { name, exact: true, ...options });
  }

  /** A room's row in the list, whatever count it shows. */
  row(name) {
    const count = '( unread| \\d+ (unread message|mention|invite).*)?';
    return this.page.getByRole('link', { name: new RegExp(`(^|\\s)${name}${count}$`) });
  }

  /** Presses an item of the menu that a right click on a room's row opens. */
  async actOn(name, item) {
    await this.row(name).click({ button: 'right' });
    await this.choose(item);
  }

  /** The words of a message in the timeline. */
  message(text) {
    return this.timeline.getByText(text, { exact: true });
  }

  /** Opens the menu of a message as a right click does. */
  async openMenu(text) {
    await this.message(text).last().click({ button: 'right' });
    await this.over.getByRole('button', { name: 'Copy Text', exact: true }).waitFor();
  }

  /** Goes to something with the pointer, from elsewhere also when it lies on it already. */
  async pointAt(locator) {
    await this.page.mouse.move(1, 1);
    await locator.hover();
  }

  /**
   * Opens the menu of what has the focus by the keyboard. WebKit and a Mac know
   * no key for it, and in Firefox the tests' key makes no menu: there the page
   * gets the event that the key makes.
   */
  async menuByKey() {
    if (isChromium(this.context.browser()) && !ON_MAC) {
      await this.page.keyboard.press('Shift+F10');
      return;
    }
    await this.page.evaluate(() => {
      const place = document.activeElement;
      const { x, y, width, height } = place.getBoundingClientRect();
      const [clientX, clientY] = [x + width / 2, y + height / 2];
      place.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX, clientY })
      );
    });
  }

  /** The buttons of the menu, picker or dialog that is open, from top to bottom. */
  async offered() {
    const buttons = await this.over.getByRole('button').all();
    return Promise.all(
      buttons.map(async (one) => (await one.getAttribute('aria-label')) ?? (await one.innerText()))
    );
  }

  /** Presses a button of what is laid over the page. */
  async choose(name) {
    await this.over.getByRole('button', { name, exact: true }).click();
  }

  /** Presses a button of the toolbar that a message shows under the pointer. */
  async press(text, name, tries = 3) {
    const message = this.message(text).last();
    await message.hover();
    // Another message can still have its own: the one meant stands beside it.
    const buttons = this.timeline.getByRole('button', { name, exact: true });
    let index = -1;
    await eventually(
      async () => {
        const { y } = await message.boundingBox();
        const tops = await buttons.evaluateAll((all) =>
          all.map((one) => one.getBoundingClientRect().top)
        );
        index = tops.findIndex((top) => top > y - 60 && top < y + 20);
        return index >= 0;
      },
      true,
      `${name} beside ${text}`
    );
    try {
      await buttons.nth(index).click(tries > 1 ? { timeout: 2000 } : {});
    } catch (error) {
      if (tries <= 1) throw error;
      // The timeline moved the message from under the pointer, and nothing was pressed.
      await this.page.mouse.move(0, 0);
      await this.press(text, name, tries - 1);
    }
  }

  /** Waits until what is typed goes into the message box. */
  async ready() {
    await eventually(
      () => this.composer.evaluate((element) => element === document.activeElement),
      true,
      'the message box has the focus'
    );
  }

  /** Presses an item of a message's menu. */
  async act(text, item) {
    await this.openMenu(text);
    await this.choose(item);
  }

  /** What the timeline reads from top to bottom, line by line. */
  async lines() {
    const text = await this.timeline.innerText();
    return text
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '');
  }

  /** The timeline's last lines, from the one given on. */
  async linesFrom(text) {
    const lines = await this.lines();
    return lines.slice(lines.lastIndexOf(text));
  }

  /** Of the given lines, those the timeline shows, in the order it does. */
  async order(...wanted) {
    return (await this.lines()).filter((line) => wanted.includes(line));
  }

  /**
   * The lines starting with `start` that the window shows of the timeline,
   * from top to bottom, with how far down each stands.
   */
  shown(start) {
    return this.timeline.evaluate((timeline, prefix) => {
      const frame = timeline.getBoundingClientRect();
      const found = [];
      const walker = document.createTreeWalker(timeline, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const node = walker.currentNode;
        if (node.nodeValue?.startsWith(prefix)) {
          const range = document.createRange();
          range.selectNode(node);
          const { top, bottom } = range.getBoundingClientRect();
          if (top >= frame.top && bottom <= frame.bottom) {
            found.push({ text: node.nodeValue, top: Math.round(top) });
          }
        }
      }
      return found;
    }, start);
  }

  /** What the timeline shows once it has stopped moving, as `shown`. */
  async settled(start) {
    let last = await this.shown(start);
    let still = 0;
    while (still < 4) {
      await this.page.waitForTimeout(40);
      const next = await this.shown(start);
      still = JSON.stringify(next) === JSON.stringify(last) && next.length > 0 ? still + 1 : 0;
      last = next;
    }
    return last;
  }

  /** Where the element is once it has stopped moving: a turned wheel may glide on. */
  async atRest(locator) {
    let last = await locator.boundingBox();
    let still = 0;
    while (still < 4) {
      await this.page.waitForTimeout(40);
      const next = await locator.boundingBox();
      still = next && JSON.stringify(next) === JSON.stringify(last) ? still + 1 : 0;
      last = next;
    }
    return last;
  }

  /** Whether the element is within what the window shows. */
  async inSight(locator) {
    // Looked for and measured in one go: one that has just gone is not waited for.
    return locator.evaluateAll(([element]) => {
      if (!element) return false;
      const { top, bottom, left, right, width, height } = element.getBoundingClientRect();
      if (width === 0 || height === 0) return false;
      const middle = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
      return middle !== null && (element.contains(middle) || middle.contains(element));
    });
  }

  async sees(locator, what) {
    await eventually(() => this.inSight(locator), true, what ?? `in sight: ${locator}`);
  }

  async seesNot(locator, what) {
    await eventually(() => this.inSight(locator), false, what ?? `out of sight: ${locator}`);
  }

  /** Waits until the page has copied this text. */
  async copies(text) {
    await eventually(() => this.page.evaluate(() => window.copied), text, 'copied');
  }

  /** The arguments of every run of a command so far. */
  asked(method) {
    return this.page.evaluate((name) => window.world.asked(name), method);
  }

  /** Waits for a command to have been run with exactly these arguments. */
  async askedFor(method, ...expected) {
    await eventually(() => this.asked(method), expected, method);
  }

  /** Changes the world behind the app: `world('push', roomId, event)`. */
  world(method, ...args) {
    return this.page.evaluate(({ name, given }) => window.world[name](...given), {
      name: method,
      given: args,
    });
  }

  /** The user turns to another window, or back to this one. */
  async inUse(used) {
    await this.page.evaluate((focused) => {
      document.hasFocus = () => focused;
      window.dispatchEvent(new Event(focused ? 'focus' : 'blur'));
    }, used);
  }

  /**
   * Presses a room in the list and takes the pointer off its row, which
   * shows no count under it.
   */
  async openRoom(name) {
    await this.link(name).click();
    await this.page.mouse.move(700, 5);
  }

  /**
   * The room list from top to bottom, under "Find a room": its rows with
   * their counts ("Ledger 4"), and between them the names of its sections.
   */
  async listed() {
    const find = await this.button('Find a room').boundingBox();
    // Between two lists there can be none for a moment.
    if (!find) return [];
    return this.page.evaluate(({ x, y, width }) => {
      const text = (element) => {
        const lines = element.innerText.split('\n').map((line) => line.trim());
        // A person's picture is the first letter of their name here.
        if (lines.length > 1 && lines[1].startsWith(lines[0])) lines.shift();
        return lines.filter((line) => line !== '').join(' ');
      };
      return Array.from(document.querySelectorAll('a[href], button'))
        .filter((element) => {
          const box = element.getBoundingClientRect();
          const middle = box.left + box.width / 2;
          return box.height > 0 && box.top > y && middle > x && middle < x + width;
        })
        .map(text)
        .filter((line) => line !== '');
    }, find);
  }

  /** What the column to the right of the messages reads, line by line. */
  async beside() {
    const box = await this.timeline.boundingBox();
    if (!box) return [];
    return this.page.evaluate((edge) => {
      const lines = [];
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const { parentElement, nodeValue } = walker.currentNode;
        const place = parentElement.getBoundingClientRect();
        const line = nodeValue.trim();
        // The header's buttons stand over the column.
        if (line && place.left >= edge && place.height > 0 && place.top > 50) lines.push(line);
      }
      return lines;
    }, box.x + box.width);
  }

  /** Turns the wheel over the timeline. */
  async wheel(deltaY) {
    const box = await this.timeline.boundingBox();
    await this.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await this.page.mouse.wheel(0, deltaY);
  }

  /**
   * Opens the page again with what a screen reader is given to say kept, and
   * waits until it shows a message.
   */
  async hear(text) {
    await listen(this.context);
    await this.page.reload();
    await this.sees(this.message(text));
  }

  /** Waits until these words are shown, and makes sure that they are said once. */
  async saidOnce(text) {
    await this.page.getByText(text).first().waitFor();
    // Whatever would say it a second time has had the time to.
    await this.page.waitForTimeout(300);
    await this.wasSaidOnce(text);
  }

  /** Makes sure that these words were said once so far, whether they still show or not. */
  async wasSaidOnce(text) {
    const said = await this.page.evaluate(() => window.said.map((one) => one.text));
    assert.deepEqual(
      said.filter((one) => one.includes(text)),
      [text]
    );
  }

  /** Nothing went wrong unseen: no page error, nothing the mock did not answer. */
  async finish() {
    assert.deepEqual(this.errors, [], 'page errors');
    assert.deepEqual(await this.page.evaluate(() => window.mockBackend.unhandled()), []);
  }
}

/** Whether the browser can play a sound: Firefox cannot without a sound device. */
const playsSound = async (browser) => {
  const page = await browser.newPage();
  const plays = await page.evaluate(async (file) => {
    const player = new Audio(`data:audio/wav;base64,${file}`);
    await player.play().catch(() => undefined);
    await new Promise((resolve) => {
      setTimeout(resolve, 1000);
    });
    return player.error === null;
  }, sound(3).toString('base64'));
  await page.close();
  return plays;
};

/** The page of the Mac app, which hears of nothing when the app quits. */
export const inMacApp = ({ context }) =>
  context.addInitScript(() => {
    Object.assign(window, { __TAURI__: {} });
    Object.defineProperty(navigator, 'userAgent', {
      value:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)',
    });
    window.addEventListener('pagehide', (event) => event.stopImmediatePropagation(), true);
  });

/**
 * Lets the page put off what React draws only when there is time, as one does
 * that is busy with what is typed: `window.busy(true)` until `busy(false)`.
 */
export const keepsBusy = ({ context }) =>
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

/**
 * Runs a suite's checks one after another, each in a new app, and closes the
 * browser. The suite fails if one of them does, after the others ran too.
 * A check whose options name what it needs of Chromium (`chromium: 'a finger
 * that scrolls'`) is left out in other browsers, and says so. One that plays
 * sound (`sound: true`) is left out where a browser has nothing to play it on,
 * and one with `notOnMac` on a Mac, which does not have what that names.
 * `MAIN_VIEW_ONLY` runs only the checks whose name contains it;
 * `MAIN_VIEW_SCREENSHOT` names a file for a picture of the page that failed last.
 */
export async function mainViewSuite(define) {
  const base = process.env.MAIN_VIEW_TEST_URL ?? 'http://127.0.0.1:8099';
  const only = process.env.MAIN_VIEW_ONLY;
  const screenshot = process.env.MAIN_VIEW_SCREENSHOT;
  const browserName = process.env.MAIN_VIEW_TEST_BROWSER ?? 'msedge';
  const browser = await openHarnessBrowser(browserName);
  const checks = [];
  define((name, options, run) => checks.push({ name, options, run }));
  const failed = [];
  let hears;
  try {
    for (const { name, options, run } of checks) {
      if (only && !name.includes(only)) continue;
      if (options.chromium && !isChromium(browser)) {
        console.log(`SKIP ${name}: it needs ${options.chromium}`);
        continue;
      }
      if (options.notOnMac && ON_MAC) {
        console.log(`SKIP ${name}: a Mac has no ${options.notOnMac}`);
        continue;
      }
      if (options.sound) hears ??= await playsSound(browser);
      if (options.sound && !hears) {
        console.log(`SKIP ${name}: it needs a sound device in this browser`);
        continue;
      }
      // `world`: calls of `window.world` made before the app starts: `['addRoom', …]`.
      const {
        at = '/home/',
        // `shell`: the app from its very start, its sign-in included (`shell.harness.tsx`).
        file = 'main-view',
        phone = false,
        settings = {},
        screen = {},
        now = NOW,
        start = {},
        pictures = {},
        query = '',
        world = [],
        // The browser is to keep files over a reload. WebKit does only with a
        // profile on disk: one of Playwright's contexts is a private session.
        // `'over a new start'`: in every browser, for `view.startAgain`.
        files = false,
      } = options;
      const opening = {
        ...(phone ? PHONE : DESKTOP),
        // Firefox has no such mode, only the size and the touches.
        ...(phone && browser.browserType().name() === 'firefox' ? { isMobile: undefined } : {}),
        locale: 'en-US',
        timezoneId: 'UTC',
        ...screen,
      };
      const profile = files === 'over a new start' && (await mkdtemp(join(tmpdir(), 'main-view-')));
      const engine = browser.browserType();
      const open = () => {
        if (profile) return openProfile(browser, profile, opening, browserName);
        return files && engine.name() === 'webkit'
          ? webkit.launchPersistentContext('', opening)
          : browser.newContext(opening);
      };
      /** A window of the app, not yet at its address. */
      const newView = async () => {
        const context = await open();
        context.setDefaultTimeout(20_000);
        context.setDefaultNavigationTimeout(40_000);
        await context.addInitScript(startClock, now);
        await context.addInitScript(keepCopies);
        await context.addInitScript((world) => {
          window.worldStart = world;
        }, start);
        await context.addInitScript((stored) => {
          // A blank page between two apps stores nothing.
          if (window.location.origin === 'null') return;
          // A player in a frame of its own has no storage.
          if (window !== window.top) return;
          // Only a new app gets them: a reload finds what the last one stored.
          if (localStorage.getItem('settings') === null) {
            localStorage.setItem('settings', JSON.stringify(stored));
          }
        }, settings);
        await context.addInitScript((changes) => {
          window.worldAtStart = changes;
        }, world);
        const page = await context.newPage();
        const view = new MainView(context, page);
        // A suite with a server of its own for media asks that.
        if (!start.homeserver) {
          await context.route('**/_matrix/client/v1/media/**', (route) => {
            const { pathname, search } = new URL(route.request().url());
            const id = pathname.split('/').at(-1);
            view.fetched.push(id + search);
            const body = view.pictures[id];
            return body ? route.fulfill({ body }) : route.fulfill({ status: 404, body: '{}' });
          });
        }
        view.pictures = { ...pictures };
        return view;
      };
      const address = `${base}/tests/${file}.html${query}#${at}`;
      let view = await newView();
      view.startAgain = async (carry) => {
        await view.context.close();
        view = await newView();
        await view.page.addInitScript((text) => {
          if (sessionStorage.getItem('test:started')) return;
          sessionStorage.setItem('test:started', '1');
          sessionStorage.setItem('dirac.updateCarry', text);
        }, carry);
        await view.page.goto(address);
        return view;
      };
      const started = Date.now();
      try {
        await options.before?.(view);
        await view.page.goto(address);
        await run(view);
        await view.finish();
      } catch (error) {
        failed.push(name);
        console.error(`FAIL ${name}`, error);
        if (screenshot) await view.page.screenshot({ path: screenshot });
      }
      await view.context.close();
      if (profile) await rm(profile, { recursive: true, force: true });
      if (failed.at(-1) !== name) console.log(`PASS ${name} (${Date.now() - started} ms)`);
    }
  } finally {
    await browser.close();
  }
  if (failed.length > 0) throw new Error(`Failed: ${failed.join('; ')}`);
}
