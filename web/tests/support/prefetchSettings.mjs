// The media pre-fetch's settings in the desktop app (Media & Uploads), for
// the suites that drive it through tauri-driver.

import { eventually } from './webdriver.mjs';

const PATIENCE = { timeout: 60_000 };
const SHOWN = "document.body.innerText.includes('Fetch the pictures and stickers')";

/**
 * Opens and closes the settings, and switches the pre-fetch, with the
 * suite's own `js` (runs a script in the page) and `clickText`.
 */
export const prefetchSettings = ({ js, clickText }) => ({
  open: async () => {
    await eventually(
      () =>
        js(
          `const tab = document.querySelector('[data-testid="account-tab"]');
           tab?.click();
           return tab ? true : null;`
        ),
      { ...PATIENCE, what: 'the account button' }
    );
    await clickText('button', 'Media & Uploads');
    await eventually(() => js(`return ${SHOWN} || null`), {
      ...PATIENCE,
      what: "the pre-fetch's settings",
    });
  },
  close: async () => {
    await js(
      `const title = Array.from(document.querySelectorAll('header *')).find(
         (el) => el.childElementCount === 0 && el.textContent === 'Media & Uploads');
       const header = title && title.closest('header');
       const buttons = header ? header.querySelectorAll('button') : [];
       buttons[buttons.length - 1]?.click();`
    );
    await eventually(() => js(`return !${SHOWN} || null`), {
      ...PATIENCE,
      what: 'the settings to close',
    });
  },
  set: async (on) => {
    let clicked = 0;
    await eventually(
      async () => {
        const state = await js(
          `const title = Array.from(document.querySelectorAll('*')).find(
             (el) => el.childElementCount === 0 && el.textContent === 'Pre-fetch media');
           let box = title;
           while (box && !box.querySelector('[aria-checked]')) box = box.parentElement;
           const toggle = box && box.querySelector('[aria-checked]');
           if (!toggle) return null;
           const now = toggle.getAttribute('aria-checked') === 'true';
           if (now !== arguments[0] && arguments[1]) toggle.click();
           return now === arguments[0] ? 'set' : 'not yet';`,
          on,
          Date.now() - clicked > 3000
        );
        if (state === 'not yet' && Date.now() - clicked > 3000) clicked = Date.now();
        return state === 'set' || undefined;
      },
      { ...PATIENCE, what: `the pre-fetch switched ${on ? 'on' : 'off'}` }
    );
  },
});
