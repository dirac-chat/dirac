import { RefObject, SyntheticEvent, createContext, useCallback, useContext, useRef } from 'react';

const CONTROL = 'button, a, input, textarea, select, [tabindex], [contenteditable]';
const LastUsedContext = createContext<RefObject<HTMLElement | null>>({ current: null });

export const LastUsedProvider = LastUsedContext.Provider;

/**
 * The control of the page pressed or typed into last. Not the one the focus
 * was on last: Tab goes over many without using them.
 */
export const useLastUsed = () => useContext(LastUsedContext);

/** Keeps it for the page whose presses and inputs `keep` gets. */
export const useKeepLastUsed = () => {
  const last = useRef<HTMLElement>(null);
  const keep = useCallback(({ target, currentTarget }: SyntheticEvent) => {
    // What is pressed in a menu comes here too: its button was pressed before.
    if (!(target instanceof Element) || !currentTarget.contains(target)) return;
    last.current = target.closest<HTMLElement>(CONTROL) ?? last.current;
  }, []);
  return { last, keep };
};
