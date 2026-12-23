import { useEffect } from 'react';

// The window's own events as well: with nothing in the page focused, only they
// say that the window came to the front.
const EVENTS = ['focus', 'blur', 'focusin', 'focusout'] as const;

/**
 * Calls `onChange` each time the document gains or loses the focus. The focus
 * can go with no event in this document, as from a frame in it: a new
 * `onChange` starts from what holds then.
 */
export const useDocumentFocusChange = (onChange: (focus: boolean) => void): void => {
  useEffect(() => {
    let focused = document.hasFocus();
    // The events come for each field and frame too: the document knows better.
    const check = () => {
      if (document.hasFocus() === focused) return;
      focused = !focused;
      onChange(focused);
    };
    EVENTS.forEach((name) => window.addEventListener(name, check, true));
    return () => EVENTS.forEach((name) => window.removeEventListener(name, check, true));
  }, [onChange]);
};
