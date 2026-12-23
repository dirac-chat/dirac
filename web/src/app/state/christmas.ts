import { useSyncExternalStore } from 'react';
import { Christmas, createChristmas } from './christmasSeason';

/**
 * The Christmas theme of this device. It is one attribute on the root
 * element, which `styles/christmas.css.ts` styles by: turning it renders
 * nothing but its own button.
 */
const store = createChristmas({
  now: () => Date.now(),
  storage: () => window.localStorage,
  setTimer: (run, ms) => window.setTimeout(run, ms),
  clearTimer: (timer) => window.clearTimeout(timer as number),
  onReturn: (run) => {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'hidden') run();
    });
    window.addEventListener('focus', run);
    window.addEventListener('pageshow', run);
  },
  onStored: (run) => window.addEventListener('storage', (event) => run(event.key)),
  show: (state) => {
    document.documentElement.toggleAttribute('data-christmas', state === 'on');
  },
});

export const useChristmas = (): Christmas => useSyncExternalStore(store.subscribe, store.get);
export const turnChristmas = store.turn;
