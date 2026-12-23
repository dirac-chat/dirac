import { useState } from 'react';

/**
 * The value, or, while `open`, the value from when it opened. For what an open
 * menu offers: its items must not move from under the pointer because the
 * message behind it was sent, or someone reacted to it.
 */
export const useHeldWhile = <T extends object>(open: boolean, value: T): T => {
  const [held, setHeld] = useState<T>();
  if (open && !held) setHeld(value);
  if (!open && held) setHeld(undefined);
  return (open && held) || value;
};
