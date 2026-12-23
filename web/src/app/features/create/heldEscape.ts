import { RefObject, useEffect, useRef } from 'react';

const holders = new WeakMap<Element, () => void>();

/**
 * While `clear` is given, Escape in this field runs it and does not close the
 * box the field is in.
 */
export const useHeldEscape = (
  field: RefObject<HTMLElement | null>,
  clear: (() => void) | undefined
): void => {
  const latest = useRef(clear);
  latest.current = clear;
  const holds = clear !== undefined;
  useEffect(() => {
    const element = field.current;
    if (!element || !holds) return undefined;
    holders.set(element, () => latest.current?.());
    return () => {
      holders.delete(element);
    };
  }, [field, holds]);
};

/** Gives an Escape to the field it was pressed in: whether it took it. */
export const takeEscape = (evt: Event): boolean => {
  const clear = evt.target instanceof Element ? holders.get(evt.target) : undefined;
  clear?.();
  return clear !== undefined;
};
