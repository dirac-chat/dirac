import { useSyncExternalStore } from 'react';
import { BUILD } from '../../backend/workerControl';
import { backendRuns } from '../host/ways';
import { appIsBack, onAppRestart, type RestartWord } from '../utils/desktop';
import { INSTALL_HOLD_LIMIT_MS } from '../utils/updateHold';
import { askedAnew } from './appQuestions';
import { onServerConnection } from './serverConnection';
import { carryOverAndReload } from './updateCarry';

/**
 * A browser tab of the desktop app while the app restarts, for an update or
 * at someone's word: it says so, waits until the app listens again, and
 * goes on by itself, with a reload if the app brought another build of the
 * page. The window of the app ends with it, and only shows that much.
 * - `installing`: the app gets ready to end; it may still go on instead;
 * - `restarting`: it ends, or is away;
 * - `late`: it has been away for longer than an update takes.
 */
export type AppRestart = 'installing' | 'restarting' | 'late';

/** Longer than an installer takes on a slow computer. */
export const LATE_MS = 3 * 60_000;
const ASK_EVERY_MS = 1_000;

type Page = {
  hearRestart: (hear: (word: RestartWord) => void) => void;
  hearConnection: (hear: (state: 'open' | 'lost') => void) => void;
  /** The build of the page the app serves now, if it names one; fails while it is away. */
  servedBuild: () => Promise<number | undefined>;
  build: number;
  reload: () => void;
  /** The app is back with the same page, which goes on. */
  back: () => void;
};

export const followAppRestart = ({
  hearRestart,
  hearConnection,
  servedBuild,
  build,
  reload,
  back,
}: Page) => {
  let state: AppRestart | undefined;
  let away = false;
  let hold: ReturnType<typeof setTimeout> | undefined;
  let late: ReturnType<typeof setTimeout> | undefined;
  let asking: ReturnType<typeof setTimeout> | undefined;
  let gone = false;
  const listeners = new Set<() => void>();
  const set = (next: AppRestart | undefined) => {
    if (state === next) return;
    state = next;
    listeners.forEach((listener) => listener());
  };
  const end = () => {
    clearTimeout(hold);
    clearTimeout(late);
    clearTimeout(asking);
    asking = undefined;
    set(undefined);
  };
  const ask = async () => {
    asking = undefined;
    const { answers, served } = await servedBuild().then(
      (now) => ({ answers: true, served: now }),
      () => ({ answers: false, served: undefined })
    );
    if (!state || gone) return;
    if (served && served !== build) {
      gone = true;
      reload();
      return;
    }
    // The same page: it goes on as it is, once it reaches the backend.
    if (answers && !away) {
      end();
      back();
      return;
    }
    clearTimeout(asking);
    asking = setTimeout(ask, ASK_EVERY_MS);
  };

  hearRestart((word) => {
    if (!word) {
      if (!away) end();
      return;
    }
    set(word === 'restart' ? 'restarting' : 'installing');
    // The app says it again while it lasts, and ends within moments of it.
    clearTimeout(hold);
    hold = setTimeout(() => {
      if (!away) end();
    }, INSTALL_HOLD_LIMIT_MS);
  });
  hearConnection((connection) => {
    away = connection === 'lost';
    if (!state) return;
    if (away) {
      clearTimeout(hold);
      set('restarting');
      clearTimeout(late);
      late = setTimeout(() => set('late'), LATE_MS);
    }
    clearTimeout(asking);
    ask();
  });
  return {
    state: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
};

const followed =
  backendRuns() === 'server'
    ? followAppRestart({
        hearRestart: onAppRestart,
        hearConnection: onServerConnection,
        servedBuild: async () => {
          const address = new URL(
            'web-build.json',
            new URL(import.meta.env.BASE_URL, window.location.origin)
          );
          const answer = await fetch(address, {
            cache: 'no-store',
            signal: AbortSignal.timeout(5_000),
          });
          const named = answer.ok && answer.headers.get('content-type')?.includes('json');
          const served: { builtAt?: unknown } = named ? await answer.json() : {};
          return typeof served.builtAt === 'number' ? served.builtAt : undefined;
        },
        build: BUILD,
        reload: () => {
          carryOverAndReload(true);
        },
        back: () => {
          askedAnew();
          appIsBack();
        },
      })
    : undefined;

/** What this tab waits for, if the desktop app restarts. */
export const useAppRestart = (): AppRestart | undefined =>
  useSyncExternalStore(followed?.subscribe ?? (() => () => undefined), () => followed?.state());
