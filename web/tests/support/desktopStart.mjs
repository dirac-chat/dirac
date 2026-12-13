// The desktop app's start in each theme: from the moment its window is
// mapped, every frame is in the theme the page shows, whatever the system's
// theme and the user's choice (`x11Frames.mjs` reads them from the X server).
// The app keeps the user's choice for its next start when the page applies
// it (`src-tauri/src/appearance.rs`); the system's theme is GTK's, set here in
// the app's own (throwaway) configuration.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describeRecording, frameStrip, recordStart, wrongFrames } from './x11Frames.mjs';
import { eventually } from './webdriver.mjs';

/** Every start, in order. The last leaves the app as a fresh one would be. */
export const START_CASES = [
  { name: 'system-dark', system: 'dark', chosen: undefined },
  { name: 'chosen-light-system-dark', system: 'dark', chosen: 'light' },
  { name: 'chosen-dark-system-light', system: 'light', chosen: 'dark' },
  // With nothing kept by the app (`forget`), only the page knows the choice:
  // the window may not show before the page has said it.
  { name: 'chosen-dark-nothing-kept', system: 'light', chosen: 'dark', forget: true },
  // The webview writes its storage late and lost it (`lose`), as when the app
  // was killed right after the choice: the app's own says the theme.
  { name: 'chosen-dark-webview-lost', system: 'light', chosen: 'dark', lose: true },
  { name: 'system-light', system: 'light', chosen: undefined },
];

/** GTK's dark preference, which the toolkit and WebKitGTK take as the system's theme. */
const setSystemTheme = (theme) => {
  const config = process.env.XDG_CONFIG_HOME;
  if (!config) throw new Error('XDG_CONFIG_HOME: the app needs a configuration of its own');
  const file = join(config, 'gtk-3.0', 'settings.ini');
  if (theme === 'dark') {
    mkdirSync(join(config, 'gtk-3.0'), { recursive: true });
    writeFileSync(file, '[Settings]\ngtk-application-prefer-dark-theme=1\n');
  } else {
    rmSync(file, { force: true });
  }
};

const quit = async (session, app) => {
  await session.end();
  // A start while the last one is still quitting would hand over to it and
  // leave (single instance).
  await eventually(
    () => {
      try {
        execFileSync('pgrep', ['-f', app]);
        return undefined;
      } catch {
        return true;
      }
    },
    { what: 'the app to quit' }
  );
};

/**
 * Starts the app in each of `START_CASES` and checks its first three
 * seconds, writing a strip of its first two into `shots` (`start-<case>.png`,
 * a frame every 100 ms). Returns the session of the last start, which the
 * suite goes on with. With `record`, only records: for an app that keeps no
 * choice, as before it did.
 */
export const checkStarts = async ({
  startSession,
  app,
  shots,
  identifier = process.env.DIRAC_APP_IDENTIFIER ?? 'chat.dirac.dev',
  record = false,
}) => {
  const kept = join(process.env.XDG_CONFIG_HOME ?? '', identifier, 'appearance.json');
  let session;
  for (const [index, start] of START_CASES.entries()) {
    const expected = start.chosen ?? start.system;
    setSystemTheme(start.system);
    if (start.forget) rmSync(kept, { force: true });
    if (start.lose) {
      const webview = join(process.env.XDG_DATA_HOME ?? '', identifier, 'localstorage');
      assert.ok(existsSync(webview), `no storage of the webview at ${webview}`);
      rmSync(webview, { recursive: true });
    }
    // eslint-disable-next-line no-await-in-loop
    const recorder = await recordStart();
    try {
      // eslint-disable-next-line no-await-in-loop
      session = await startSession();
    } catch (error) {
      recorder.stop();
      // eslint-disable-next-line no-await-in-loop
      await recorder.done.catch(() => undefined);
      throw error;
    }
    // eslint-disable-next-line no-await-in-loop
    const recording = await recorder.done;
    const js = (script, ...args) => session.execute(script, ...args);
    // Without a choice, the page follows the system's theme as the test set
    // it: GTK's preference, which WebKitGTK takes for the system's. A chosen
    // theme is the windows' own, which the webview then reports instead.
    // eslint-disable-next-line no-await-in-loop
    const systemDark = await js("return matchMedia('(prefers-color-scheme: dark)').matches");
    if (!record) {
      assert.equal(
        systemDark,
        (start.chosen ?? start.system) === 'dark',
        `${start.name}: the system's theme in the page`
      );
    }
    // eslint-disable-next-line no-await-in-loop
    await eventually(
      () =>
        js(
          'return document.documentElement.classList.contains(arguments[0]) || null',
          `${expected}-theme`
        ),
      { what: `${start.name}: the page in the ${expected} theme` }
    );
    console.log(`start, ${start.name}: ${describeRecording(recording, expected)}`);
    if (shots) {
      const { png, times } = frameStrip(recording);
      writeFileSync(join(shots, `start-${start.name}.png`), png);
      writeFileSync(join(shots, `start-${start.name}.json`), JSON.stringify({ expected, times }));
    }
    if (!record) {
      const wrong = wrongFrames(recording, expected);
      assert.equal(
        wrong.length,
        0,
        wrong.length &&
          `${start.name}: ${wrong.length} frames not in the ${expected} theme, ${wrong[0].t} to ${
            wrong.at(-1).t
          } ms after the window was mapped`
      );
    }

    const next = START_CASES[index + 1];
    if (!next) break;
    // The next start's choice, made as the settings page makes it: by an app
    // that is up (before that the page still has the webview's own storage,
    // and what the app kept then replaces it), with the reload once the app
    // has written it.
    // eslint-disable-next-line no-await-in-loop
    await eventually(
      () => js("return document.querySelector('#root')?.childElementCount > 0 || null"),
      { what: `${start.name}: the app in its window` }
    );
    // eslint-disable-next-line no-await-in-loop
    await js(
      `const settings = JSON.parse(localStorage.getItem('settings') ?? '{}');
       if (arguments[0]) {
         settings.useSystemTheme = false;
         settings.themeId = arguments[0] + '-theme';
       } else {
         settings.useSystemTheme = true;
         delete settings.themeId;
       }
       localStorage.setItem('settings', JSON.stringify(settings));
       return Promise.resolve(localStorage.flush?.()).then(() => {
         setTimeout(() => location.reload());
         return true;
       });`,
      next.chosen ?? null
    );
    if (!record) {
      const want = next.chosen
        ? { whenLight: next.chosen, whenDark: next.chosen }
        : { whenLight: 'light', whenDark: 'dark' };
      // eslint-disable-next-line no-await-in-loop
      await eventually(
        () => {
          if (!existsSync(kept)) return undefined;
          const { preference } = JSON.parse(readFileSync(kept, 'utf8'));
          return JSON.stringify(preference) === JSON.stringify(want) || undefined;
        },
        { what: `the app to keep the choice for ${next.name}` }
      );
    } else {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
    // eslint-disable-next-line no-await-in-loop
    await quit(session, app);
  }
  return session;
};
