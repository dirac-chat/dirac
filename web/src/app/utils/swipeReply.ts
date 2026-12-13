/**
 * Decides what a finger on a message is doing: a swipe to the left answers
 * the message, anything else is left to whoever handles it (the browser's
 * scrolling, the swipe to the right that goes back to the chat list).
 *
 * The direction is decided once, with the same slop and the same ratio as
 * that other swipe, so no movement is taken by both.
 */

/** How far a finger moves, in pixels, before its direction is decided. */
export const SWIPE_SLOP = 10;
/** More vertical than this share of the horizontal movement is a scroll. */
const VERTICAL_SHARE = 0.75;
/** How far the message moves, in pixels, before letting go answers it. */
export const SWIPE_THRESHOLD = 56;
/** An armed swipe that comes back this much is no longer armed. */
const DISARM_SLACK = 8;
/** The most the message moves past the threshold, however far the finger goes. */
const MOST_STRETCH = 20;

export type SwipeReplyState = {
  /** `pending` until the direction is clear; `released` for good once it is not ours. */
  phase: 'pending' | 'swiping' | 'released';
  /** How far to the left the message is, in pixels. */
  offset: number;
  /** Letting go now answers the message. */
  armed: boolean;
};

export const SWIPE_START: SwipeReplyState = { phase: 'pending', offset: 0, armed: false };
const RELEASED: SwipeReplyState = { phase: 'released', offset: 0, armed: false };

/** With the finger up to the threshold, then ever less. */
export const swipeOffset = (travel: number): number => {
  if (travel <= SWIPE_THRESHOLD) return Math.max(0, travel);
  return SWIPE_THRESHOLD + MOST_STRETCH * (1 - Math.exp((SWIPE_THRESHOLD - travel) / 60));
};

/** The swipe after the finger moved to `dx`, `dy` from where it was put down. */
export const swipeMoved = (state: SwipeReplyState, dx: number, dy: number): SwipeReplyState => {
  if (state.phase === 'released') return state;
  if (state.phase === 'pending') {
    const x = Math.abs(dx);
    const y = Math.abs(dy);
    if (x < SWIPE_SLOP && y < SWIPE_SLOP) return state;
    if (dx > 0 || y > x * VERTICAL_SHARE) return RELEASED;
  }
  // Counted from where the direction was decided, so the message starts to
  // move under the finger without a jump.
  const offset = swipeOffset(-dx - SWIPE_SLOP);
  const armed = offset >= SWIPE_THRESHOLD - (state.armed ? DISARM_SLACK : 0);
  return { phase: 'swiping', offset, armed };
};

/** How much of the way to the threshold the message has come, 0 to 1. */
export const swipeProgress = (offset: number): number => Math.min(1, offset / SWIPE_THRESHOLD);

const OWN_GESTURE =
  '[data-no-swipe], input, textarea, select, [contenteditable="true"], [role="slider"], video[controls], audio[controls]';

/**
 * Whether what the finger is on moves sideways itself: a slider, a text
 * field, or something that scrolls (a wide code block or table, a strip of
 * pictures), also when that has reached its end, where one more push is not
 * meant for the message.
 */
export const takesSidewaysTouch = (target: Element, row: Element): boolean => {
  if (target.closest(OWN_GESTURE)) return true;
  for (let el: Element | null = target; el && el !== row; el = el.parentElement) {
    if (el.scrollWidth > el.clientWidth + 1) {
      const { overflowX } = getComputedStyle(el);
      if (overflowX === 'auto' || overflowX === 'scroll') return true;
    }
  }
  return false;
};
