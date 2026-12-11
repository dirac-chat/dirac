import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * The waits before a picture that could not be had or shown is asked for
 * again by itself. After the last one the view offers Retry; it never shows
 * a broken picture meanwhile.
 */
export const MEDIA_RETRY_WAITS_MS = [1_000, 3_000, 10_000];

export type MediaRetry = {
  /** How many times the load was tried again by itself since `key` came. */
  tries: number;
  /** Waiting to try again. */
  waiting: boolean;
  /** No try is left: the view offers Retry. */
  exhausted: boolean;
  /** Tries again after the next wait; false when none is left. */
  schedule: () => boolean;
  /** Starts over (a Retry by hand, a picture that showed). */
  reset: () => void;
};

/**
 * Tries `run` again a bounded number of times, a while apart, for the
 * picture named `key`; a new key starts over. The browser coming back
 * online starts over as well, for a picture that gave up.
 */
export const useMediaRetry = (key: string, run: () => void): MediaRetry => {
  const [tries, setTries] = useState(0);
  const [waiting, setWaiting] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const runRef = useRef(run);
  runRef.current = run;

  const clear = () => {
    clearTimeout(timer.current);
    timer.current = undefined;
  };

  useEffect(() => {
    setTries(0);
    setWaiting(false);
    return clear;
  }, [key]);

  const schedule = useCallback((): boolean => {
    if (timer.current !== undefined) return true;
    const wait = MEDIA_RETRY_WAITS_MS[tries];
    if (wait === undefined) return false;
    setWaiting(true);
    timer.current = setTimeout(() => {
      timer.current = undefined;
      setWaiting(false);
      setTries((value) => value + 1);
      runRef.current();
    }, wait);
    return true;
  }, [tries]);

  const reset = useCallback(() => {
    clear();
    setTries(0);
    setWaiting(false);
  }, []);

  const exhausted = tries >= MEDIA_RETRY_WAITS_MS.length && !waiting;
  useEffect(() => {
    if (!exhausted) return undefined;
    const again = () => {
      setTries(0);
      runRef.current();
    };
    window.addEventListener('online', again);
    return () => window.removeEventListener('online', again);
  }, [exhausted]);

  return { tries, waiting, exhausted, schedule, reset };
};
