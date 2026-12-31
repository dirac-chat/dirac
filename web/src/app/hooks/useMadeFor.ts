import { useCallback, useState } from 'react';

type Made<T> = { key: string; value: T };

/**
 * A value that belongs to `key`: with another one it is made anew, in the same
 * drawing, and nothing of the last is left. `change` is of the key it was given
 * out for, and does nothing once there is another. `make` hears whether it is
 * the first value of all.
 */
export const useMadeFor = <T>(
  key: string,
  make: (isFirst: boolean) => T
): [value: T, change: (update: (value: T) => T) => void] => {
  const [kept, setKept] = useState<Made<T>>(() => ({ key, value: make(true) }));
  let made = kept;
  if (kept.key !== key) {
    made = { key, value: make(false) };
    setKept(made);
  }

  const change = useCallback(
    (update: (value: T) => T) =>
      setKept((last) => {
        if (last.key !== key) return last;
        const value = update(last.value);
        return Object.is(value, last.value) ? last : { key, value };
      }),
    [key]
  );
  return [made.value, change];
};
