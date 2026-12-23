import React, { useCallback, useRef, useState } from 'react';
import { Text } from 'folds';
import { useAlive } from '../../hooks/useAlive';
import { reasonOf } from '../../utils/reasonOf';
import { useSay } from './said';
import * as css from './controls.css';

export { reasonOf };

/** Something a row does that can take a moment and can fail. */
export type Doing = {
  busy: boolean;
  /** Why it failed the last time; gone once it is tried again. */
  problem?: string;
  /** Runs it, one at a time; settles to whether it was done. */
  run: (act: () => Promise<unknown>) => Promise<boolean>;
  /** Forgets the last failure, once what it was about is changed or given up. */
  clear: () => void;
};

/** `done` is what a screen reader says once it was done, where nothing else tells. */
export const useAct = (done?: string): Doing => {
  const say = useSay();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const running = useRef(false);
  const alive = useAlive();
  const run = useCallback(
    async (act: () => Promise<unknown>) => {
      if (running.current) return false;
      running.current = true;
      setBusy(true);
      setProblem(undefined);
      try {
        await act();
        if (done && alive()) say(done);
        return true;
      } catch (error) {
        if (alive()) setProblem(reasonOf(error));
        return false;
      } finally {
        running.current = false;
        if (alive()) setBusy(false);
      }
    },
    [alive, say, done]
  );
  const clear = useCallback(() => setProblem(undefined), []);
  return { busy, problem, run, clear };
};

/** What went wrong with a row, under it. */
export function Problem({ children }: { children?: string }) {
  if (!children) return null;
  return (
    <Text size="T200" className={css.Problem} role="alert">
      {children}
    </Text>
  );
}
