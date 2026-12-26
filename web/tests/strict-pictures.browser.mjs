// "Never, even for profiles" (Settings > Media) on every screen of the app
// (`support/screens.mjs`), in a world where everybody and everything has a
// picture: none is asked for but where the user went to see, choose or change
// pictures. That those screens do ask for them with "Always", and what a press
// loads, is `strict-pictures-places`.
//
//   STRICT_ONLY=members,profile   only these screens
import assert from 'node:assert/strict';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';
import { SCREENS } from './support/screens.mjs';
import { STRICT, openWorld, several } from './support/strictPictures.mjs';

const base = process.env.APP_SCREENS_TEST_URL ?? 'http://127.0.0.1:8099';
const browser = await openHarnessBrowser(process.env.APP_SCREENS_TEST_BROWSER ?? 'msedge');

const EMOJI = /^(emote-|sticker-)/;
/** One's own picture and banner. */
const OWN = /^(avatar|banner)-wren$/;
/** Where pictures load all the same, by screen and state, and which. */
const LOADS = {
  'emoji-board': EMOJI,
  stickers: EMOJI,
  'message-reaction': EMOJI,
  // The settings open on the page of the account, a room's and a space's on
  // the one that changes their picture.
  'settings emojis & stickers': EMOJI,
  ...Object.fromEntries(
    [
      'settings',
      'settings-time-zone-menu',
      'devices-loading',
      'devices-fail',
      'device-details',
      'device-verify',
      'log-out',
    ].map((name) => [name, OWN])
  ),
  'room-settings': /^room-general$/,
  'room-settings emojis & stickers': EMOJI,
  'space-settings': /^space-field-notes$/,
  'space-settings emojis & stickers': EMOJI,
};
/** Their steps press a picture, which is not there: `strict-pictures-places` has them. */
const NEEDS_PICTURE = ['picture-viewer'];
const only = (process.env.STRICT_ONLY || undefined)?.split(',');
const screens = SCREENS.filter(
  ({ name }) => !NEEDS_PICTURE.includes(name) && (!only || only.includes(name))
);

const wrong = [];
let seen = 0;
/** Goes through a screen's states, and tells of each which pictures it asked for. */
const visit = async (screen, width, tell) => {
  const view = await openWorld(browser, base, {
    path: screen.path,
    settings: { ...screen.settings, ...STRICT },
    vary: [...(screen.with ?? []), 'picturesToo'],
    width,
  });
  try {
    // What was open before the screen's own steps is held to nothing.
    tell(screen.name, 'opened', view.news(), true);
    if (screen.open) await screen.open(view.app);
    tell(screen.name, '', view.news());
    for (const [state, step] of Object.entries(screen.states ?? {})) {
      // eslint-disable-next-line no-await-in-loop
      await step(view.app);
      tell(screen.name, state, view.news());
    }
    if (view.errors.length > 0) wrong.push(`${screen.name} at ${width}: ${view.errors[0]}`);
  } catch (error) {
    if (process.env.APP_SCREENS_SCREENSHOT) {
      await view.page.screenshot({ path: process.env.APP_SCREENS_SCREENSHOT });
    }
    wrong.push(`${screen.name} at ${width}: ${String(error.message).split('\n')[0]}`);
  } finally {
    await view.close();
  }
};

try {
  await several(screens, async (screen) => {
    const widths = screen.widths ?? [1440, 390, 820];
    // One width each, turn about: every screen, and every width.
    const width = widths[screens.indexOf(screen) % Math.min(widths.length, 2)];
    await visit(screen, width, (name, state, asked, held) => {
      seen += 1;
      const allowed = held ? undefined : LOADS[`${name} ${state}`.trim()] ?? LOADS[name];
      const more = asked.filter((picture) => !allowed?.test(picture));
      if (more.length > 0) wrong.push(`${name} ${state} at ${width} loads ${more.join(', ')}`);
    });
  });
} finally {
  await browser.close();
}
assert.deepEqual(wrong, []);
assert.ok(seen >= screens.length && screens.length > 0, 'no screen was opened');
console.log(`PASS ${seen} states of ${screens.length} screens ask for no picture`);
