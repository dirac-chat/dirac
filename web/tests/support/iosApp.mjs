import { elementId, eventually, webdriver } from './webdriver.mjs';

// The iOS app in a simulator, driven through Appium's XCUITest driver: its
// page as a WebDriver page, and what the user does outside it (Home, Control
// Center, turning the device) as the driver's own commands.

const PATIENCE = { timeout: 90_000 };

// What the app may ask while a suite is about something else: whether an
// encrypted room shows link previews, and to verify a further device.
const ANSWER_QUESTIONS = `
  if (!window.__answering) {
    window.__answering = setInterval(() => {
      const later = !window.__verifies && document.querySelector('[data-testid="verify-later"]');
      const off = document.body.innerText.includes('Show link previews here?') &&
        Array.from(document.querySelectorAll('button')).find((b) => b.innerText.trim() === 'Keep off');
      (later || off)?.click();
    }, 250);
  }
  return true;`;

/**
 * Starts a session on a simulator, with the app in front.
 *
 * @param {{ url: string, udid: string, bundleId: string, port: number,
 *   app?: string, derivedData?: string, hardwareKeyboard?: boolean, env?: Record<string, string>,
 *   acceptAlerts?: boolean, headless?: boolean }} options `app` is installed afresh, so
 *   that it starts with no data (else it is taken as it is); `port` is the simulator's own for the driver; `env` is
 *   the environment the app starts with; `acceptAlerts` allows what the system asks the user;
 *   `headless` leaves a simulator without a window as it is (else the driver starts it anew with one).
 */
export const iosApp = async ({
  url,
  udid,
  bundleId,
  port,
  app,
  derivedData,
  hardwareKeyboard = false,
  env = undefined,
  acceptAlerts = false,
  headless = false,
}) => {
  const capabilities = {
    platformName: 'iOS',
    'appium:automationName': 'XCUITest',
    'appium:udid': udid,
    'appium:bundleId': bundleId,
    'appium:wdaLocalPort': port,
    'appium:wdaLaunchTimeout': 240_000,
    // The driver looks again whether the simulator has started, on a busy Mac
    // for longer than the two minutes it takes otherwise.
    'appium:simulatorStartupTimeout': 600_000,
    'appium:newCommandTimeout': 0,
    // Else it streams all that the simulator's system logs, which nobody reads here: most of a
    // processor of a small Mac.
    'appium:skipLogCapture': true,
    'appium:webviewConnectTimeout': 30_000,
    // The inspector names the app's process, not its identifier.
    'appium:additionalWebviewBundleIds': ['*'],
    'appium:noReset': !app,
    // Else the driver has iOS show its keyboard on the screen in any case.
    'appium:forceSimulatorSoftwareKeyboardPresence': !hardwareKeyboard,
    ...(app ? { 'appium:app': app } : {}),
    ...(acceptAlerts ? { 'appium:autoAcceptAlerts': true } : {}),
    ...(env ? { 'appium:processArguments': { env } } : {}),
    ...(derivedData ? { 'appium:derivedDataPath': derivedData } : {}),
    ...(headless ? { 'appium:isHeadless': true } : {}),
  };
  // The first one on a machine also builds and installs what drives the simulator. Where that took
  // too long, it goes on there and keeps the simulator for a while, and is done for a later one.
  const start = async (more) => {
    try {
      return await webdriver(url).session(capabilities, 290_000);
    } catch (error) {
      if (more === 0 || !/timeout|to be released/i.test(error.message)) throw error;
      await new Promise((resolve) => {
        setTimeout(resolve, 20_000);
      });
      return start(more - 1);
    }
  };
  const session = await start(8);
  const native = (name, args = {}) =>
    session.command('POST', '/execute/sync', { script: `mobile: ${name}`, args: [args] });
  const toContext = (name) => session.command('POST', '/context', { name });

  /** Talks to the page: after each start of the app, its webview is a new one. */
  const toPage = () =>
    eventually(
      async () => {
        const names = await session.command('GET', '/contexts');
        // The number at the end grows: the newest page, not one that ended.
        const page = names
          .filter((name) => name.startsWith('WEBVIEW'))
          .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
          .pop();
        if (!page) return undefined;
        await toContext(page);
        if (!(await session.execute('return !!document.body'))) return undefined;
        return session.execute(ANSWER_QUESTIONS);
      },
      { ...PATIENCE, what: "the app's page" }
    );
  /** Runs `act` with the driver on the system instead of the page. */
  const outside = async (act) => {
    await toContext('NATIVE_APP');
    const result = await act();
    return result;
  };

  const js = (script, ...args) => session.execute(script, ...args);
  const waitFor = (css, what = css) =>
    eventually(() => js('return !!document.querySelector(arguments[0])', css), {
      ...PATIENCE,
      what,
    });
  // React may render the element again between finding and clicking it, so a
  // stale element is looked up afresh.
  const click = (css) =>
    eventually(
      async () => {
        const [element] = await session.find(css);
        if (!element) return undefined;
        await session.click(element);
        return true;
      },
      { ...PATIENCE, what: css }
    );
  /** Clicks the element under `css` that shows `text`. */
  const clickText = (css, text) =>
    eventually(
      async () => {
        const found = await js(
          `return Array.from(document.querySelectorAll(arguments[0]))
             .find((el) => (el.innerText ?? '').trim() === arguments[1]) ?? null`,
          css,
          text
        );
        if (!found) return undefined;
        await session.click(elementId(found));
        return true;
      },
      { ...PATIENCE, what: `${css} showing ${text}` }
    );
  // A sheet that slides in just then keeps the field from taking anything.
  const type = (css, text) => {
    let again = false;
    return eventually(
      async () => {
        const [element] = await session.find(css);
        if (!element) return undefined;
        // One that failed can have typed all the same.
        if (again) await session.command('POST', `/element/${element}/clear`, {});
        again = true;
        await session.type(element, text);
        return true;
      },
      { ...PATIENCE, what: `typing into ${css}` }
    );
  };

  /** Holds a finger on a point of the page, wherever its window is. */
  const hold = async (x, y, seconds = 1.2) => {
    await outside(async () => {
      const [page] = await session.find('XCUIElementTypeWebView', 'class name');
      await native('touchAndHold', { elementId: page, x, y, duration: seconds });
    });
    await toPage();
  };

  /**
   * Presses keys of an attached keyboard, by their numbers (USB HID): what a
   * real one sends, also with nothing focused. The driver's own typing goes
   * to a focused field alone, and calls up the keyboard on the screen.
   */
  const press = async (...usages) => {
    await outside(async () => {
      for (const usage of usages) {
        await native('performIoHidEvent', { page: 7, usage, durationSeconds: 0.04 });
        await new Promise((resolve) => {
          setTimeout(resolve, 150);
        });
      }
    });
    await toPage();
  };
  /**
   * Types letters and spaces with those keys. The system begins a sentence
   * with a capital, so compare without regard to case. The message box is
   * typed into with this only: `type` writes into the page past the editor,
   * which puts the words in the wrong order there.
   */
  const keys = (text) => {
    if (!/^[a-z ]+$/.test(text)) throw new Error(`Letters and spaces only: ${text}`);
    return press(
      ...Array.from(text, (one) => (one === ' ' ? 0x2c : 0x04 + one.charCodeAt(0) - 97))
    );
  };

  return {
    session,
    js,
    hold,
    press,
    keys,
    waitFor,
    click,
    clickText,
    type,
    toPage,
    outside,
    native,
    screenshot: session.screenshot,
    turn: (orientation) =>
      outside(() => session.command('POST', '/orientation', { orientation })).then(toPage),
    /** Ends the app's process and starts it again. */
    restart: async () => {
      await outside(async () => {
        await native('terminateApp', { bundleId });
        await native('launchApp', { bundleId });
      });
      await toPage();
    },
    /** Goes Home, does `meanwhile`, and comes back to the app as it was left. */
    leaveFor: async (meanwhile) => {
      await outside(() => native('pressButton', { name: 'home' }));
      await meanwhile();
      await native('activateApp', { bundleId });
      await toPage();
    },
    /** What the system shows over everything, by its elements' XPath; the app may not run. */
    onScreen: async (xpath) => {
      await toContext('NATIVE_APP');
      await session.command('POST', '/appium/settings', {
        settings: { defaultActiveApplication: 'com.apple.springboard' },
      });
      try {
        return await session.find(xpath, 'xpath');
      } finally {
        await session.command('POST', '/appium/settings', {
          settings: { defaultActiveApplication: 'auto' },
        });
      }
    },
    end: session.end,
  };
};
