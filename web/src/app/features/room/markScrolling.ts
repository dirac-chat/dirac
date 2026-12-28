/** How long nothing may have scrolled for the rows to count as still. */
const STILL_MS = 150;

/**
 * Marks the timeline while it scrolls (`data-scrolling`). The style sheet of the
 * rows leaves out then what a row does as the pointer comes to it: rows that
 * pass under a resting pointer would cost every step of the scroll a frame more.
 */
export const markScrolling = (scroll: HTMLElement): (() => void) => {
  let timer: number | undefined;
  const rest = () => {
    timer = undefined;
    scroll.removeAttribute('data-scrolling');
  };
  const onScroll = () => {
    if (timer === undefined) scroll.setAttribute('data-scrolling', '');
    else window.clearTimeout(timer);
    timer = window.setTimeout(rest, STILL_MS);
  };
  scroll.addEventListener('scroll', onScroll, { passive: true });
  return () => {
    scroll.removeEventListener('scroll', onScroll);
    window.clearTimeout(timer);
    rest();
  };
};
