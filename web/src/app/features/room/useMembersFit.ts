import { RefObject, useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useElementSizeObserver } from '../../hooks/useElementSizeObserver';
import { getRoomScale } from '../../utils/textScale';

/** The least of a room's name that stays beside the button for its members, in pixels of the layout. */
const NAME_MIN = 100;

/**
 * Whether a narrow header has room for the Members button beside the room's
 * name; without it the room's menu has them. `nameRef` is the box that takes
 * all the header has left, with the name last in it, and `buttonsRef` the one
 * with the buttons, all of one size, of which the last is always there.
 * Measured anew before anything is painted once `changes` does, and soon after
 * any other change of the width.
 */
export const useMembersFit = (
  nameRef: RefObject<HTMLElement | null>,
  buttonsRef: RefObject<HTMLElement | null>,
  narrow: boolean,
  changes: string
): boolean => {
  const [fits, setFits] = useState(true);
  const shown = !narrow || fits;
  const shownRef = useRef(shown);

  const measure = useCallback(() => {
    const box = nameRef.current;
    const name = box?.lastElementChild;
    const button = buttonsRef.current?.querySelector('[data-room-menu]');
    if (!box || !name || !button) return;
    const left = box.getBoundingClientRect().right - name.getBoundingClientRect().left;
    // Not laid out, as under another page.
    if (left <= 0) return;
    const beside = shownRef.current ? left : left - button.getBoundingClientRect().width;
    // One that is there goes a little later than it comes: no rounding makes it blink.
    setFits(beside >= NAME_MIN * getRoomScale() - (shownRef.current ? 1 : 0));
  }, [nameRef, buttonsRef]);

  useLayoutEffect(() => {
    shownRef.current = shown;
    if (narrow) measure();
  }, [measure, narrow, shown, changes]);
  useElementSizeObserver(
    useCallback(() => nameRef.current, [nameRef]),
    measure
  );
  return shown;
};
