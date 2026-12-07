import { useEffect } from 'react';

export const useDocumentFocusChange = (onChange: (focus: boolean) => void) => {
  useEffect(() => {
    let localFocus = document.hasFocus();

    const handleFocus = () => {
      if (document.hasFocus()) {
        if (localFocus) return;
        localFocus = true;
        onChange(localFocus);
      } else if (localFocus) {
        localFocus = false;
        onChange(localFocus);
      }
    };

    // The window coming back to the front, with nothing in it focused,
    // fires no `focusin`: its own `focus` says so.
    document.addEventListener('focusin', handleFocus);
    document.addEventListener('focusout', handleFocus);
    window.addEventListener('focus', handleFocus);
    window.addEventListener('blur', handleFocus);
    return () => {
      document.removeEventListener('focusin', handleFocus);
      document.removeEventListener('focusout', handleFocus);
      window.removeEventListener('focus', handleFocus);
      window.removeEventListener('blur', handleFocus);
    };
  }, [onChange]);
};
