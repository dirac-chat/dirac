import React, { ReactNode, useEffect, useRef } from 'react';
import { focusLost } from '../../utils/dom';
import * as css from './controls.css';

/**
 * Buttons that come and go with what they do. Once the one with the focus is
 * gone, the first of those left has it: the keyboard would start over at the
 * top of the window.
 */
export function FocusStays({ children }: { children: ReactNode }) {
  const place = useRef<HTMLSpanElement>(null);
  const had = useRef(false);
  // After every change of the buttons.
  useEffect(() => {
    if (!focusLost()) had.current = !!place.current?.contains(document.activeElement);
    else if (had.current) {
      place.current?.querySelector<HTMLElement>('button:enabled')?.focus({ preventScroll: true });
    }
  });
  return (
    <span
      ref={place}
      className={css.FocusStays}
      onFocus={() => {
        had.current = true;
      }}
    >
      {children}
    </span>
  );
}
