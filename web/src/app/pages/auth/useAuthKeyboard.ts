import { useLayoutEffect } from 'react';
import { useKeyboardHeight } from '../../hooks/useKeyboardHeight';

// Android resizes the window. Mobile browsers can shrink just the visual
// viewport, leaving the bottom of the scroll area behind the keyboard.
export function useAuthKeyboard() {
  const { keyboardHeight, viewportHeight } = useKeyboardHeight();
  useLayoutEffect(() => {
    if (!keyboardHeight) return undefined;
    const reveal = () => {
      const field = document.activeElement;
      if (!(field instanceof HTMLInputElement)) return;
      const submit = field.form?.querySelector('button[type="submit"]');
      const target =
        submit &&
        submit.getBoundingClientRect().bottom - field.getBoundingClientRect().top <
          viewportHeight - 80
          ? submit
          : field;
      target.scrollIntoView({ block: 'nearest' });
    };
    reveal();
    document.addEventListener('focusin', reveal);
    return () => document.removeEventListener('focusin', reveal);
  }, [keyboardHeight, viewportHeight]);
  return keyboardHeight ? viewportHeight : undefined;
}
