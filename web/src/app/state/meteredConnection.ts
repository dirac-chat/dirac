import { atom } from 'jotai';
import { isMeteredSignalAvailable } from '../utils/connectivity';

const STORAGE_KEY = 'meteredConnection';

// The last value the native side reported, remembered across launches. Storage
// can throw outright (private modes, blocked site data), and a wrong answer
// here is only ever a brief one, so every access degrades to "unmetered".
const readStoredMetered = (): boolean => {
  try {
    return localStorage.getItem(STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
};

const writeStoredMetered = (metered: boolean) => {
  try {
    localStorage.setItem(STORAGE_KEY, metered ? 'true' : 'false');
  } catch {
    // Persisting is an optimization for the next launch, never load-bearing.
  }
};

/**
 * Seeded from the last known value on Android, and from nothing at all
 * elsewhere. The real answer is one async command away, and a phone that was on
 * mobile data when it was last closed is overwhelmingly likely to still be:
 * without this, `unmetered` mode would auto-load whatever scrolled past during
 * that window, which is the exact data spend the mode exists to avoid. A wrong
 * guess costs a moment of media gated behind a View button.
 */
const baseMetered = atom(isMeteredSignalAvailable() ? readStoredMetered() : false);

/**
 * Whether the network the device is using right now is metered — mobile data,
 * or a hotspot/Wi-Fi the OS counts against a data allowance.
 *
 * Deliberately NOT part of `connectionState`: that one answers "is there a
 * working connection at all", this one "is the connection expensive". The two
 * move independently — a metered network is perfectly online, and an offline
 * device is neither cheap nor expensive to use.
 *
 * Fed by `MeteredConnectionBinder` from the Android `tauri-plugin-connectivity`
 * and left at a constant `false` everywhere else, where no such signal exists.
 */
export const meteredConnectionAtom = atom<boolean, [boolean], undefined>(
  (get) => get(baseMetered),
  (get, set, metered) => {
    // The native side re-emits on every app resume, so most writes say nothing
    // new; skipping those keeps the resume path off localStorage entirely.
    if (get(baseMetered) === metered) return undefined;
    set(baseMetered, metered);
    writeStoredMetered(metered);
    return undefined;
  }
);
