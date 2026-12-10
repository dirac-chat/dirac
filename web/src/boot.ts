// The page's first module. In the desktop app the storage the page keeps
// between starts comes from the app's backend (`backend/pageStorage.ts`) and
// must be in place before any other module reads `localStorage`; everywhere
// else the app starts at once.
import { installPageStorage } from './backend/pageStorage';
import { showStartWaitNotice } from './startWaitNotice';

/** Set while a reload for a module that did not load is under way. */
const RELOADED = 'dirac_boot_reloaded';

const reloadedOnce = (): boolean => {
  try {
    const before = sessionStorage.getItem(RELOADED) === '1';
    sessionStorage.setItem(RELOADED, '1');
    return before;
  } catch {
    return true;
  }
};

const waited = showStartWaitNotice();

installPageStorage()
  .catch((error: unknown) => {
    // eslint-disable-next-line no-console
    console.warn('Dirac keeps what the page saves in the webview this time', error);
  })
  .finally(waited)
  .then(() => import('./index'))
  .then(() => {
    try {
      sessionStorage.removeItem(RELOADED);
    } catch {
      // Nothing was set.
    }
  })
  .catch((error: unknown) => {
    // The app's module did not load: the dev server bundled dependencies
    // again, or a new deployment replaced it while the page loaded. A load
    // of the page gets the current one; a second failure is the page's to
    // show.
    if (!reloadedOnce()) window.location.reload();
    else throw error;
  });
