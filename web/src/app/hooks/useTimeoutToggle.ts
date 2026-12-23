import { useCallback, useEffect, useState } from 'react';

const HOLD_MS = 1500;

/** Whether the returned function was called in the last second and a half. */
export function useTimeoutToggle(): [boolean, () => void] {
  // A new object for each press, so that each one starts the time anew.
  const [press, setPress] = useState<object>();

  useEffect(() => {
    if (!press) return undefined;
    const timer = window.setTimeout(() => setPress(undefined), HOLD_MS);
    return () => window.clearTimeout(timer);
  }, [press]);

  return [press !== undefined, useCallback(() => setPress({}), [])];
}
