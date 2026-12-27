// The page's first module. In the desktop app the storage the page keeps
// between starts comes from the app's backend (`backend/pageStorage.ts`) and
// must be in place before any other module reads `localStorage`; everywhere
// else the app starts at once.
//
// The base styles are imported here, in the entry, because only an entry's
// styles are sure to come before all others: the build puts those of
// `./index` in an order that what is loaded on demand changes. Of two equal
// rules the later wins, so a base style that came late would take back what
// the app's own styles set. `scripts/check-web-dist.mjs` checks the order.
import '@fontsource/inter/variable.css';
import 'folds/dist/style.css';
import './index.css';
import './colors.css';
import { inQuestionWindow } from './app/host/ways';
import { installPageStorage } from './backend/pageStorage';
import { appLoaded, nextReload } from './bootReload';
import { showStartWaitNotice } from './startWaitNotice';

const waited = showStartWaitNotice();

/**
 * Whether the user goes elsewhere: Firefox and Safari then end what the page
 * still loads, which is no loss, and a load now would pull them back.
 */
let leaving = false;
window.addEventListener('beforeunload', () => {
  leaving = true;
});

/**
 * In the app, what the page kept across a restart it asked for
 * (`carryOverAndRestart`) goes where the reload's carry is read
 * (`restoreCarriedOver`). Waits a moment at most.
 */
const takeRestartCarry = async (): Promise<void> => {
  if (!(window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__) return;
  const { invoke } = await import('@tauri-apps/api/core');
  const carry = await Promise.race([
    invoke<string | null>('plugin:dirac-host-tauri|take_carry').catch(() => null),
    new Promise<null>((resolve) => {
      setTimeout(() => resolve(null), 1_000);
    }),
  ]);
  if (carry) sessionStorage.setItem('dirac.updateCarry', carry);
};

/** The small window of the tray menu's questions shows one, and starts no client. */
const questionWindow = inQuestionWindow();
/** It asks at once, with what the page keeps (the theme) or without. */
const QUESTION_WAITS_MS = 1_500;

(questionWindow
  ? Promise.race([
      installPageStorage(),
      new Promise<void>((resolve) => {
        setTimeout(resolve, QUESTION_WAITS_MS);
      }),
    ])
  : installPageStorage().then(takeRestartCarry)
)
  .catch((error: unknown) => {
    // eslint-disable-next-line no-console
    console.warn('Dirac keeps what the page saves in the webview this time', error);
  })
  .finally(waited)
  .then(() => (questionWindow ? import('./questionWindow') : import('./index')))
  .then(appLoaded)
  .catch((error: unknown) => {
    // The app's module did not load: the dev server bundled dependencies
    // again, a new deployment replaced it while the page loaded, or the
    // network went meanwhile. A load of the page gets the current one, and
    // some more with pauses follow where that fails too.
    if (leaving) return;
    const pause = nextReload();
    if (pause === undefined) throw error;
    setTimeout(() => {
      if (!leaving) window.location.reload();
    }, pause);
  });
