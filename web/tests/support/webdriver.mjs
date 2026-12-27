import { execFileSync } from 'node:child_process';

// A small W3C WebDriver client: enough to drive the desktop app's webview
// through tauri-driver, without a dependency.

const ELEMENT = 'element-6066-11e4-a52e-4f735466cecf';

/** The ID of an element reference, in the W3C form or the older one. */
export const elementId = (reference) => reference?.[ELEMENT] ?? reference?.ELEMENT;

export const webdriver = (origin) => {
  const call = async (method, path, body, timeout = 180_000) => {
    if (process.env.DIRAC_TRACE) {
      const what = JSON.stringify(body ?? '')
        .replace(/\s+/g, ' ')
        .slice(0, 140);
      console.log(
        `trace ${new Date().toISOString()} ${method} ${path.replace(
          /^\/session\/[^/]+/,
          ''
        )} ${what}`
      );
    }
    const response = await fetch(`${origin}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      // A page that stops answering fails the step instead of the whole run
      // waiting forever.
      signal: AbortSignal.timeout(timeout),
    }).catch((error) => {
      if (process.env.DIRAC_HANG_DIAG) {
        try {
          execFileSync(process.env.DIRAC_HANG_DIAG, [method, path], { stdio: 'inherit' });
        } catch {
          // Only a look.
        }
      }
      throw new Error(`${method} ${path}: ${error.message}`);
    });
    const json = await response.json();
    if (!response.ok || json.value?.error) {
      throw new Error(`${method} ${path}: ${JSON.stringify(json.value ?? json)}`);
    }
    return json.value;
  };

  return {
    /** Starts the app and returns a session that drives its window. */
    session: async (capabilities, timeout = undefined) => {
      const { sessionId } = await call(
        'POST',
        '/session',
        { capabilities: { alwaysMatch: capabilities } },
        timeout
      );
      const s = (path) => `/session/${sessionId}${path}`;
      const session = {
        id: sessionId,
        end: () => call('DELETE', s('')),
        /** Runs a script in the page; `arguments` are passed as given. */
        execute: (script, ...args) => call('POST', s('/execute/sync'), { script, args }),
        /** Runs a script that calls `arguments[arguments.length - 1]` when done. */
        executeAsync: (script, ...args) => call('POST', s('/execute/async'), { script, args }),
        find: async (selector, using = 'css selector') => {
          const found = await call('POST', s('/elements'), {
            using,
            value: selector,
          });
          return found.map(elementId);
        },
        click: (element) => call('POST', s(`/element/${element}/click`), {}),
        type: (element, text) => call('POST', s(`/element/${element}/value`), { text }),
        screenshot: async () => Buffer.from(await call('GET', s('/screenshot')), 'base64'),
        url: () => call('GET', s('/url')),
        /** Any other command of the session, such as those a driver adds. */
        command: (method, path, body) => call(method, s(path), body),
      };
      return session;
    },
  };
};

/**
 * Polls until `check` returns something truthy, and returns it.
 *
 * @param {() => any} check
 * @param {{ timeout?: number, interval?: number, what?: string }} [options]
 */
export const eventually = async (check, { timeout = 60_000, interval = 250, what } = {}) => {
  const deadline = Date.now() + timeout;
  let last;
  for (;;) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const value = await check();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out: ${what ?? check.toString()}${last ? ` (${last.message})` : ''}`);
    }
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setTimeout(resolve, interval);
    });
  }
};
