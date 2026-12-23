// The settings in the desktop app's window, for the suites that drive it
// through tauri-driver: the same as `openSettings.mjs` does in a browser.

import { eventually } from './webdriver.mjs';

const PATIENCE = { timeout: 60_000 };

/** Opens and reads the settings with the suite's own `js`, which runs a script in the page. */
export const desktopSettings = ({ js }) => {
  const until = (script, what, ...args) =>
    eventually(async () => (await js(script, ...args)) || undefined, { ...PATIENCE, what });
  /** The text of the row of a setting, by its id in `catalogue.ts`; null without it. */
  const row = (id) =>
    js(
      `return document.querySelector('[data-setting="' + arguments[0] + '"]')?.innerText ?? null`,
      id
    );
  /** Presses a button of the page that is open, by its words or its name. */
  const press = (name) =>
    until(
      `const found = [...document.querySelectorAll('[data-testid="settings-page"] button')].find(
         (one) => [one.innerText.trim(), one.getAttribute('aria-label')].includes(arguments[0]));
       if (!found || found.disabled) return null;
       found.click();
       return true;`,
      `the button ${name}`,
      name
    );
  return {
    row,
    press,
    /** Opens the page `name`, from wherever the window is. */
    open: async (name) => {
      await until(
        `if (document.querySelector('[data-testid="settings"]')) return true;
         document.querySelector('[data-testid="account-tab"]')?.click();
         return null;`,
        'the settings'
      );
      await until(
        `const entry = [...document.querySelectorAll('[data-settings-menu] button')].find(
           (one) => one.innerText.trim() === arguments[0]);
         entry?.click();
         return !!entry;`,
        `${name} in the menu`,
        name
      );
      await until(
        `return [...document.querySelectorAll('[data-testid="settings"] h1')].some(
           (one) => one.innerText.trim() === arguments[0])`,
        `the page ${name}`,
        name
      );
    },
    close: async () => {
      await js(`document.querySelector('[aria-label="Close settings"]')?.click()`);
      await until(
        `return !document.querySelector('[data-testid="settings"]')`,
        'the settings to close'
      );
    },
    /** Switches a setting on or off, and waits until it is. */
    set: async (id, on) => {
      let pressed = 0;
      await eventually(
        async () => {
          const again = Date.now() - pressed > 3000;
          const state = await js(
            `const toggle = document.querySelector(
               '[data-setting="' + arguments[0] + '"] [role="switch"]');
             if (!toggle) return null;
             const now = toggle.getAttribute('aria-checked') === 'true';
             if (now !== arguments[1] && arguments[2]) toggle.click();
             return now === arguments[1] ? 'set' : 'not yet';`,
            id,
            on,
            again
          );
          if (state === 'not yet' && again) pressed = Date.now();
          return state === 'set' || undefined;
        },
        { ...PATIENCE, what: `${id} switched ${on ? 'on' : 'off'}` }
      );
    },
    /** All that the page shows. */
    text: () =>
      js(`return document.querySelector('[data-testid="settings-page"]')?.innerText ?? ''`),
  };
};
