import { pageStorageStandsIn } from './backend/pageStorage';

/** Set while a reload for a module that did not load is under way. */
const RELOADED = 'dirac_boot_reloaded';

/**
 * Whether the page may load again because its app did not: once, and never
 * where the browser keeps nothing for it, as nothing would then tell the next
 * load that it is the second.
 */
export const mayReloadOnce = (): boolean => {
  if (pageStorageStandsIn('sessionStorage')) return false;
  try {
    if (window.sessionStorage.getItem(RELOADED) === '1') return false;
    window.sessionStorage.setItem(RELOADED, '1');
    return true;
  } catch {
    return false;
  }
};

/** The app loaded: a later failure may reload the page again. */
export const appLoaded = (): void => {
  try {
    window.sessionStorage.removeItem(RELOADED);
  } catch {
    // Nothing was set.
  }
};
