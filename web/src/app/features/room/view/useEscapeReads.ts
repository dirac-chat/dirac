import { useEffect, useEffectEvent, useRef } from 'react';
import { isKeyHotkey } from 'is-hotkey';
import { overlayOpen } from '../../../utils/dom';
import { escapeTaken } from '../../../utils/escapeTaken';

/**
 * Calls `onEscape` for an Escape that is meant for the room, wherever the focus
 * is: not one that closes what is open over the page, nor one that the part
 * with the focus used.
 */
export const useEscapeReads = (onEscape: () => void): void => {
  const tell = useEffectEvent(onEscape);
  const wasCovered = useRef(false);

  useEffect(() => {
    // Whatever closes for the key is still open as it goes down.
    const look = () => {
      wasCovered.current = overlayOpen();
    };
    const onKeyDown = (evt: KeyboardEvent) => {
      if (!isKeyHotkey('escape', evt) || evt.repeat) return;
      if (!wasCovered.current && !escapeTaken(evt)) tell();
    };
    window.addEventListener('keydown', look, true);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', look, true);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, []);
};
