import { useRef } from 'react';

/**
 * Whether what is open has the frame of a narrow window, which it was given as
 * it opened, and keeps until it closes. Another frame would build what is in it
 * anew: a window made wider or narrower, or a tablet that is turned, would take
 * what is written there, the zoom of a picture and the page of a document.
 * The frame it has takes the look that the window has room for.
 */
export const useFrameAsOpened = (narrow: boolean, open = true): boolean => {
  const opened = useRef<boolean>(undefined);
  if (!open) opened.current = undefined;
  else opened.current ??= narrow;
  return opened.current ?? narrow;
};
