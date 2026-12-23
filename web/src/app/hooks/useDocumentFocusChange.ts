import { useEffect, useEffectEvent } from 'react';

// The window's own events as well: with nothing in the page focused, only they
// say that the window came to the front.
const EVENTS = ['focus', 'blur', 'focusin', 'focusout'] as const;

/** Calls `onChange` each time the document gains or loses the focus. */
export const useDocumentFocusChange = (onChange: (focus: boolean) => void): void => {
  const tell = useEffectEvent(onChange);

  useEffect(() => {
    let focused = document.hasFocus();
    // The events come for each field and frame too: the document knows better.
    const check = () => {
      if (document.hasFocus() === focused) return;
      focused = !focused;
      tell(focused);
    };
    EVENTS.forEach((name) => window.addEventListener(name, check));
    return () => EVENTS.forEach((name) => window.removeEventListener(name, check));
  }, []);
};
