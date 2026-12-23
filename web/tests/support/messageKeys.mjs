// What the app shows of the account's message keys: their state in Settings >
// Devices & Encryption, and the shield on the rail, which never shows keys merely loading.

import assert from 'node:assert/strict';
import { eventually } from './homeserver.mjs';
import { closeSettings, openSettings, settingRow } from './openSettings.mjs';

/** Opens Settings > Devices & Encryption, unless it is open. */
export const openDevices = async (page, patience) => {
  const here = settingRow(page, 'verified');
  if ((await here.count()) === 0) await openSettings(page, 'Devices & Encryption', patience);
  await here.getByText('This device is verified', { exact: true }).waitFor(patience);
};

export const closeDevices = closeSettings;

/** What the page says of keys that are not all here, beside the state it says it for. */
const SAID = [
  ['waiting', 'Waiting for the keys needed to read your messages.'],
  ['loading', 'Message keys are still loading.'],
  ['stalled', 'The key to your message backup has not arrived.'],
];

/** The state of the keys as the page, open, shows it: `complete` for none. */
export const keysState = async (page) => {
  const text = await settingRow(page, 'verified').innerText();
  const said = SAID.find(([, words]) => text.includes(words));
  if (said) return said[0];
  // Whatever else it says beside the title is why some did not come.
  if (text.trim() !== 'This device is verified') return 'failed';
  return (await page.getByTestId('backup-restore-progress').count()) > 0 ? 'loading' : 'complete';
};

/** Waits in Devices until every key is here, then closes it. */
export const restoreOver = async (page, patience) => {
  await openDevices(page, patience);
  await eventually(async () => (await keysState(page)) === 'complete', {
    every: 200,
    ...patience,
  }).catch(async () => {
    const text = await settingRow(page, 'verified').innerText();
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
