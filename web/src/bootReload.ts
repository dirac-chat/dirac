import { pageStorageStandsIn } from './backend/pageStorage';

/** How often in a row the page was loaded again for a module that did not load. */
const RELOADED = 'dirac_boot_reloaded';

/**
 * How long each further load of the page waits. The first is at once: the
 * module may have been replaced. Where the network went, as from Wi-Fi to a VPN,
 * it is often back within seconds; a page left empty would not come back.
 */
const PAUSES_MS = [0, 1_000, 3_000, 10_000, 30_000];

/**
 * In how many milliseconds the page may load again because its app did not, or
 * undefined when it may not: after a few times, and never where the browser
 * keeps nothing for it, as nothing would then tell the next load how many
 * there were.
 */
export const nextReload = (): number | undefined => {
  if (pageStorageStandsIn('sessionStorage')) return undefined;
  try {
    const times = Number(window.sessionStorage.getItem(RELOADED));
    const pause = PAUSES_MS[times];
    if (pause !== undefined) window.sessionStorage.setItem(RELOADED, String(times + 1));
    return pause;
  } catch {
    return undefined;
  }
};

/** The app loaded: a later failure starts from the first pause. */
export const appLoaded = (): void => {
  try {
    window.sessionStorage.removeItem(RELOADED);
  } catch {
    // Nothing was set.
  }
};
