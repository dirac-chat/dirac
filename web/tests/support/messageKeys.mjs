// What the app shows of the account's message keys: their state in Settings >
// Devices, and the shield on the rail, which never shows keys merely loading.

import assert from 'node:assert/strict';
import { eventually } from './homeserver.mjs';

const SECURITY = '[data-testid="device-security"]';

/** Opens Settings > Devices, unless it is open. */
export const openDevices = async (page, patience) => {
  if ((await page.locator(SECURITY).count()) === 0) {
    await page.getByTestId('account-tab').click(patience);
    await page.getByRole('button', { name: 'Devices', exact: true }).click(patience);
  }
  await page
    .locator(SECURITY)
    .getByText('This device is verified', { exact: false })
    .waitFor(patience);
};

export const closeDevices = async (page, patience) => {
  await page.keyboard.press('Escape');
  await page.locator(SECURITY).waitFor({ state: 'detached', ...patience });
};

/** The state of the keys as Devices, open, shows it: `complete` for none. */
export const keysState = async (page) => {
  const security = page.locator(SECURITY);
  const [state, restoring] = await Promise.all([
    security.getAttribute('data-keys'),
    page.getByTestId('backup-restore-progress').count(),
  ]);
  return state ?? (restoring > 0 ? 'loading' : 'complete');
};

/** Waits in Devices until every key is here, then closes it. */
export const restoreOver = async (page, patience) => {
  await openDevices(page, patience);
  await eventually(async () => (await keysState(page)) === 'complete', {
    every: 200,
    ...patience,
  }).catch(async () => {
    const text = await page.locator(SECURITY).innerText();
    assert.fail(`the message keys status stayed: ${text.replace(/\s+/g, ' ')}`);
  });
  await closeDevices(page, patience);
};

/**
 * Records every shield the rail shows for this device from now on, also
 * across reloads. `shields()` gives them, each as its need and keys state.
 */
export const watchShield = async (page) => {
  const seen = [];
  await page.exposeFunction('recordShield', (shield) => seen.push(shield));
  const observe = () => {
    let last;
    const look = () => {
      const tab = document.querySelector('[data-testid="recovery-tab"]');
      const now = tab
        ? [tab.getAttribute('data-need'), tab.getAttribute('data-keys')].filter(Boolean).join(' ')
        : undefined;
      if (now !== undefined && now !== last) /** @type {any} */ (window).recordShield(now);
      last = now;
    };
    new MutationObserver(look).observe(document, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-need', 'data-keys'],
    });
    look();
  };
  await page.addInitScript(observe);
  await page.evaluate(observe);
  return { shields: () => [...seen] };
};
