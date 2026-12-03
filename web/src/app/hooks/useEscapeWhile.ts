import { useEffect } from 'react';
import { isKeyHotkey } from 'is-hotkey';

/**
 * Calls `onEscape` when Escape is pressed anywhere while `active`. An editor
 * that is read-only while it saves does not get its keys, yet Escape still
 * aborts a save that has not been handed to the backend. A key the editor
 * handled itself (`preventDefault`) is left alone.
 */
export const useEscapeWhile = (active: boolean, onEscape: () => void): void => {
  useEffect(() => {
    if (!active) return undefined;
    const handleKeyDown = (evt: KeyboardEvent) => {
      if (!evt.defaultPrevented && isKeyHotkey('escape', evt)) onEscape();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [active, onEscape]);
};
