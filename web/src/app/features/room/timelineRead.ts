/** A box on screen, as `getBoundingClientRect` gives it. */
export type ScreenBox = { left: number; right: number; top: number; bottom: number };

/** How far, in pixels, a row may end below the view and still count as seen. */
const END_SLACK = 2;

/**
 * Whether a row is seen to its end: its bottom edge is in the view between
 * `top` and `bottom`. The newest message counts as read only then, not while
 * just its top shows at the bottom of the view.
 */
export const rowEndInView = (row: ScreenBox, top: number, bottom: number): boolean =>
  row.bottom > row.top && row.bottom > top && row.bottom <= bottom + END_SLACK;

/**
 * Points across the part of a row inside the view, at its middle height: if
 * none of them shows the timeline itself, something is over the row (a
 * dialog, a sheet, the room left on screen while the next one opens).
 */
export const coverProbes = (row: ScreenBox, view: ScreenBox): Array<{ x: number; y: number }> => {
  const top = Math.max(row.top, view.top);
  const bottom = Math.min(row.bottom, view.bottom);
  const left = Math.max(row.left, view.left);
  const right = Math.min(row.right, view.right);
  if (bottom <= top || right <= left) return [];
  const y = (top + bottom) / 2;
  const width = right - left;
  return [0.15, 0.5, 0.85].map((at) => ({ x: left + width * at, y }));
};
