import { useCallback, useRef, useState } from 'react';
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

export const useDoing = (): Doing => {
  const alive = useAlive();
  const running = useRef(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const run = useCallback<Doing['run']>(
    async (act, why = wordsOf) => {
      if (running.current) return false;
      running.current = true;
      setBusy(true);
      setProblem(undefined);
      try {
        await act();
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
