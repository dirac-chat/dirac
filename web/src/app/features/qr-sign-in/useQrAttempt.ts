import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * How long the backend's stream has to say why a sign-in failed before the
 * command's own error is shown, in milliseconds: either may arrive first,
 * and the stream's is the one with words for the user.
 */
const REASON_WITHIN = 500;

/** A sign-in with a QR code that a view runs; see `useQrAttempt`. */
export type QrAttempt = {
  /** The attempt under way or last made, as the backend's stream names it. */
  attempt: string | undefined;
  /** Why its command failed; set a moment after it has. */
  error: string | undefined;
  start: (scanned?: number[]) => void;
  /** Gives up the one under way, which tells the other device. */
  stop: () => void;
};

/**
 * Runs one sign-in at a time, each under a name of its own, so that what is
 * said or asked about one never touches the next. The view going away ends
 * the one under way. `run` hears from its last argument whether its sign-in is
 * still the one under way.
 */
export const useQrAttempt = (
  run: (attempt: string, scanned: number[] | undefined, wanted: () => boolean) => Promise<void>,
  cancel: (attempt: string) => void
): QrAttempt => {
  const [attempt, setAttempt] = useState<string>();
  const [error, setError] = useState<string>();
  const running = useRef<string>(undefined);
  const telling = useRef<number>(undefined);
  const latest = useRef({ run, cancel });
  latest.current = { run, cancel };

  const stop = useCallback(() => {
    const under = running.current;
    running.current = undefined;
    window.clearTimeout(telling.current);
    setAttempt(undefined);
    setError(undefined);
    if (under !== undefined) latest.current.cancel(under);
  }, []);

  const start = useCallback(
    (scanned?: number[]) => {
      stop();
      const name = crypto.randomUUID();
      running.current = name;
      setAttempt(name);
      latest.current
        .run(name, scanned, () => running.current === name)
        .then(
          () => {
            if (running.current === name) running.current = undefined;
          },
          (reason: unknown) => {
            if (running.current !== name) return;
            running.current = undefined;
            window.clearTimeout(telling.current);
            telling.current = window.setTimeout(
              () => setError(reason instanceof Error ? reason.message : 'Something went wrong.'),
              REASON_WITHIN
            );
          }
        );
    },
    [stop]
  );

  useEffect(
    () => () => {
      const under = running.current;
      running.current = undefined;
      window.clearTimeout(telling.current);
      if (under !== undefined) latest.current.cancel(under);
    },
    []
  );

  return { attempt, error, start, stop };
};
