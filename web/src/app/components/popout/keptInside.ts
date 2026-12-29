/** Between the edge of the window and a menu that was moved away from it, in px. */
const EDGE = 8;

/** Where something of this size begins to be within the room, as near as it can to `wanted`. */
export const inside = (wanted: number, size: number, room: number): number =>
  Math.max(EDGE, Math.min(wanted, room - EDGE - size));

type Sides = ['left', 'right'] | ['top', 'bottom'];

/**
 * Moves what sticks out of the window into it, along one axis. A menu that fit
 * on no side of what was pressed was given no place there: it goes to `pressed`.
 */
const keepAlong = (
  box: HTMLElement,
  [from, to]: Sides,
  { at, size, room, pressed }: { at: number; size: number; room: number; pressed: number }
) => {
  const { style } = box;
  const unplaced = style[from] === 'unset' && style[to] === 'unset';
  if (!unplaced && at > -1 && at + size < room + 1) return;
  style[from] = `${inside(unplaced ? pressed : at, size, room)}px`;
  style[to] = 'unset';
};

/** Keeps a menu that has its place beside `pressed` all in the window. */
export const keepInside = (box: HTMLElement, pressed: { x: number; y: number }) => {
  const { left, top, width, height } = box.getBoundingClientRect();
  const { clientWidth, clientHeight } = document.documentElement;
  keepAlong(box, ['left', 'right'], {
    at: left,
    size: width,
    room: clientWidth,
    pressed: pressed.x,
  });
  keepAlong(box, ['top', 'bottom'], {
    at: top,
    size: height,
    room: clientHeight,
    pressed: pressed.y,
  });
};
