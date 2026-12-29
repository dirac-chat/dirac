// What the suites of the settings share: opening the harness page in one of
// three windows, reading what is kept and asked, and running the checks.
//
// PREFERENCES_ONLY runs the checks whose name has it, or one of several with
// "|" between them; PREFERENCES_SHOTS is a directory to leave a picture of
// every page in, and of what a failed check left open.
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import { openHarnessBrowser } from './harnessBrowser.mjs';
import { unevenButtons } from './unevenButtons.mjs';
import { unseenFocus } from './unseenFocus.mjs';

const only = process.env.PREFERENCES_ONLY;
const shots = process.env.PREFERENCES_SHOTS;
/** The accounts that most checks act on. */
export const MIKA = '@mika:harbor.example';
export const OWL = '@nightowl:sky.example';
/** The pages a check has opened. */
const opened = new AsyncLocalStorage();

const VIEWS = {
  wide: { viewport: { width: 1440, height: 900 } },
  tablet: { viewport: { width: 1100, height: 780 }, hasTouch: true, isMobile: true },
  phone: { viewport: { width: 412, height: 892 }, hasTouch: true, isMobile: true },
};
const ROOM = '/home/!room:harbor.example';

const eventually = async (read, wanted, what) => {
  let last;
  // Ten seconds, as for everything else that is waited for: a busy machine takes its time.
  for (let tries = 0; tries < 200; tries += 1) {
    last = await read();
    try {
      assert.deepEqual(last, wanted);
      return;
    } catch {
      await new Promise((resolve) => {
        setTimeout(resolve, 50);
      });
    }
  }
  // Without words of its own it says how the two differ.
  if (what) assert.deepEqual(last, wanted, what);
  assert.deepEqual(last, wanted);
};

/** What the page asked the backend, one kind of command. */
const asked = (page, method) =>
  page.evaluate(
    (name) =>
      window.mockBackend
        .calls()
        .filter((call) => call.method === name)
        .map((call) => call.params),
    method
  );
const held = (page, type, account = MIKA) =>
  page.evaluate(([id, name]) => window.preferences.world.read(id, name) ?? null, [account, type]);

const inWorld = (page, act, value) =>
  page.evaluate(
    ([source, given]) => {
      // eslint-disable-next-line no-new-func
      new Function('world', 'value', source)(window.preferences.world, given);
    },
    [act, value]
  );

/** Chooses files where the button given asks for them. */
const chooseFiles = async (page, button, files) => {
  const chooser = page.waitForEvent('filechooser');
  await button.click();
  await (await chooser).setFiles(files);
};

/** Chooses `name` in the menu a row's button opens. */
export const pick = async ({ page, row }, id, name) => {
  await row(id).getByRole('button').first().click();
  await page.getByRole('menuitemradio', { name }).click();
  await page.getByRole('menu').waitFor({ state: 'detached' });
};

export const radio =
  (id, name) =>
  ({ row }) =>
    row(id).getByRole('radio', { name, exact: true }).click();

export const flip =
  (id) =>
  ({ row }) =>
    row(id).getByRole('switch').click();

/** The helpers of a suite whose page and browser the environment names under `prefix`. */
export const preferencesSuite = async (prefix) => {
  const origin = process.env[`${prefix}_TEST_URL`] ?? 'http://127.0.0.1:8098';
  const browser = await openHarnessBrowser(process.env[`${prefix}_TEST_BROWSER`] ?? 'msedge');

  /**
   * A page with nothing in it yet, in one of the three windows, and the errors
   * it will have.
   *
   * @param {string} view
   * @param {import('playwright-core').BrowserContextOptions} [options]
   */
  const blank = async (view, options) => {
    const context = await browser.newContext({
      ...VIEWS[view],
      colorScheme: 'dark',
      deviceScaleFactor: shots ? 1.5 : 1,
      reducedMotion: 'reduce',
      locale: 'en-US',
      timezoneId: 'UTC',
      ...options,
    });
    const page = await context.newPage();
    opened.getStore()?.push(page);
    const problems = [];
    page.on('pageerror', (error) => problems.push(String(error)));
    return { context, page, problems };
  };

  /**
   * Opens the harness: `at` is what the address says of the settings, `stored`
   * what the device has kept, `before` runs on the page before anything else.
   *
   * @param {string} view
   * @param {{ at?: string, query?: string, stored?: object, before?: () => void } &
   *   import('playwright-core').BrowserContextOptions} options
   */
  const open = async (view, { at = '', query = '', stored, before, ...options } = {}) => {
    const { context, page, problems } = await blank(view, options);
    if (stored) {
      await page.addInitScript((items) => {
        if (sessionStorage.getItem('stored')) return;
        sessionStorage.setItem('stored', '1');
        Object.entries(items).forEach(([key, value]) =>
          localStorage.setItem(key, JSON.stringify(value))
        );
      }, stored);
    }
    if (before) await page.addInitScript(before);
    await page.goto(`${origin}/tests/preferences.html?${query}#${ROOM}${at && `?${at}`}`);
    const settings = page.getByTestId('settings');
    await page.getByTestId('room').waitFor({ state: at ? 'attached' : 'visible' });
    // They load with their first opening; on a phone the menu lies beside its page.
    if (at) {
      await settings
        .locator('[data-settings-menu], [data-testid="settings-page"]')
        .first()
        .waitFor({ state: 'attached' });
    }
    return {
      page,
      context,
      settings,
      phone: view === 'phone',
      kept: () => page.evaluate(() => window.preferences.settings()),
      address: () => page.evaluate(() => window.location.hash.split('?')[1] ?? ''),
      heading: (name) => settings.getByRole('heading', { level: 1, name, exact: true }),
      row: (id) => settings.locator(`[data-setting="${id}"]`),
      done: async () => {
        const unhandled = await page.evaluate(() => window.mockBackend.unhandled());
        await context.close();
        assert.deepEqual(problems, [], 'errors on the page');
        assert.deepEqual(unhandled, [], 'asked the backend for something unknown');
      },
    };
  };

  const checks = [];
  /** A check in each of the views named, or in all three. */
  const check = (name, run, views = Object.keys(VIEWS)) =>
    views.forEach((view) => checks.push({ name: `${name} (${view})`, view, run }));

  const settingChecks = (name, at, query, steps, views) =>
    check(
      name,
      async (view) => {
        const at_ = await open(view, { at, query });
        for (const [what, act, wanted] of steps) {
          await act(at_);
          await eventually(
            async () => {
              const kept = await at_.kept();
              return Object.fromEntries(Object.keys(wanted).map((key) => [key, kept[key] ?? null]));
            },
            wanted,
            what
          );
        }
        await at_.done();
      },
      views
    );

  /** Leaves a picture of what shows now. */
  const shoot = async (page, name, view) => {
    if (shots) await page.screenshot({ path: path.join(shots, `${name}.${view}.png`) });
  };

  /** What holds on every page; leaves its picture too. */
  const checkPage = (name, at, query, views) =>
    check(
      `${name}: every control has a name and shows the focus, and nothing sticks out`,
      async (view) => {
        const { page, settings, done } = await open(view, { at, query });
        await page.waitForTimeout(150);
        const controls = (await settings.ariaSnapshot())
          .split('\n')
          .filter((line) => /^\s*- (button|switch|radio|textbox|link|menuitem\w*)\b/.test(line));
        assert.ok(controls.length > 3, `only ${controls.length} controls: is it there?`);
        const nameless = controls.filter((line) => !/^\s*- \w+\s+["/]/.test(line));
        assert.deepEqual(nameless, []);
        const wide = await page.evaluate(() => {
          const scroller = document.querySelector('[data-testid="settings-page"]');
          return [
            document.documentElement.scrollWidth - window.innerWidth,
            scroller ? scroller.scrollWidth - scroller.clientWidth : 0,
          ];
        });
        assert.deepEqual(wide, [0, 0], 'wider than the window');
        assert.deepEqual(await unevenButtons(page), [], 'uneven buttons side by side');
        if (shots) {
          const picture = path.join(shots, `${name}.${view}.png`);
          await page.screenshot({ path: picture });
          const more = await page.evaluate(() => {
            const scroller = document.querySelector('[data-testid="settings-page"]');
            return scroller ? scroller.scrollHeight - scroller.clientHeight : 0;
          });
          if (more > 0) {
            const { width, height } = page.viewportSize();
            await page.setViewportSize({ width, height: height + more });
            await page.screenshot({ path: picture.replace('.png', '.whole.png') });
          }
          await page.emulateMedia({ colorScheme: 'light' });
          await page.waitForTimeout(100);
          await page.screenshot({ path: picture.replace('.png', '.light.png') });
        }
        assert.deepEqual(await unseenFocus(page), [], 'focus that does not show');
        await done();
      },
      views
    );

  /** Runs the checks asked for, four at a time, and ends with their result. */
  const run = async () => {
    let failed = 0;
    const queue = checks.filter(
      ({ name }) => !only || only.split('|').some((part) => name.includes(part))
    );
    const work = async () => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        const pages = [];
        try {
          await opened.run(pages, () => next.run(next.view));
          console.log(`ok   ${next.name}`);
        } catch (error) {
          failed += 1;
          console.log(`FAIL ${next.name}\n${error?.stack ?? error}`);
          // How it looked then, and nothing left open.
          for (const page of pages.filter((one) => !one.isClosed())) {
            const picture = `failed ${next.name.replace(/[^\w() ]/g, '')}.png`;
            if (shots) await page.screenshot({ path: path.join(shots, picture) }).catch(() => {});
            await page.context().close();
          }
        }
      }
    };
    const total = queue.length;
    await Promise.all(Array.from({ length: 4 }, work));
    await browser.close();
    console.log(`${total - failed} of ${total} checks passed`);
    process.exit(failed ? 1 : 0);
  };

  return {
    ROOM,
    asked,
    blank,
    check,
    checkPage,
    chooseFiles,
    eventually,
    held,
    inWorld,
    open,
    origin,
    run,
    settingChecks,
    shoot,
    unevenButtons,
  };
};
