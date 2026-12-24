import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useAlive } from '../../hooks/useAlive';

/** One act at a time with what became of it: running, or why it failed. */
export type Doing = {
  busy: boolean;
  problem: string | undefined;
  /** Runs `act` unless one is running; whether it succeeded. */
  run: (act: () => Promise<unknown>, why?: (error: unknown) => string) => Promise<boolean>;
};

const wordsOf = (error: unknown): string =>
  error instanceof Error && error.message ? error.message : 'Something went wrong.';

/** For how long an act that is done waits to be shown, as on a lost connection. */
const SHOWN_LIMIT_MS = 10_000;

/**
 * The homeserver's answer can be there before what it changed is shown. With
 * `shown`, which is something else then, an act that succeeded runs until that,
 * so that nobody does it twice.
 */
export const useDoing = (shown?: string): Doing => {
  const alive = useAlive();
  const shownNow = useRef(shown);
  const goOn = useRef<() => void>(undefined);
  useLayoutEffect(() => {
    shownNow.current = shown;
    return () => goOn.current?.();
  }, [shown]);
  const running = useRef(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const run = useCallback<Doing['run']>(
    async (act, why = wordsOf) => {
      if (running.current) return false;
      running.current = true;
      setBusy(true);
      setProblem(undefined);
      const before = shownNow.current;
      try {
        await act();
        if (before !== undefined && before === shownNow.current && alive()) {
          await new Promise<void>((resolve) => {
            goOn.current = resolve;
            setTimeout(resolve, SHOWN_LIMIT_MS);
          });
        }
        return true;
      } catch (error) {
        if (alive()) setProblem(why(error));
        return false;
      } finally {
        running.current = false;
        if (alive()) setBusy(false);
      }
    },
    [alive]
  );
  return { busy, problem, run };
};
