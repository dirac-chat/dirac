import { RefObject, useCallback, useState } from 'react';
import { useElementSizeObserver } from '../../../hooks/useElementSizeObserver';
import { getRoomScale } from '../../../utils/textScale';

/** Under this width the box has no room for all its buttons. */
const NARROW_BOX = 480;
/** The width of the page that tells it until the box itself was measured. */
const NARROW_PAGE = 500;

/** How high the message box is, and whether it is a narrow one. */
export const useBoxSize = (boxRef: RefObject<HTMLElement | null>) => {
  const [isNarrow, setIsNarrow] = useState(() => window.innerWidth < NARROW_PAGE * getRoomScale());
  const [height, setHeight] = useState(0);
  useElementSizeObserver(
    useCallback(() => boxRef.current, [boxRef]),
    useCallback((width: number, newHeight: number) => {
      // Not laid out, as under another page.
      if (width === 0) return;
      setIsNarrow(width < NARROW_BOX * getRoomScale());
      setHeight(newHeight);
    }, [])
  );
  return { isNarrow, height };
};
