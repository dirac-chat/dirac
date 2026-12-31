// Where the tiles of a call go. One rule for every number of people and every
// window: the arrangement whose tiles are the largest, or a wider one that is
// close, with more of each name; none of them flatter than a camera's picture
// sideways nor slimmer than one upright. Alone, one fills the stage. The order
// is the caller's: nothing here moves anybody for speaking.

export type Rect = { left: number; top: number; width: number; height: number };

/** The places of all tiles, and how high they are together: more than the stage, and it scrolls. */
export type Arrangement = { rects: Rect[]; height: number };

const GAP = 8;
const FLATTEST = 16 / 9;
const SLIMMEST = 3 / 4;
/** How much of the largest size is close to it. */
const CLOSE = 0.85;
/**
 * A face is still told apart in a tile of this size; with smaller ones the stage scrolls. On a stage
 * that is lower itself, over an on-screen keyboard, they are as high as it is: none is cut off.
 */
const LEAST = 96;
/** Beside something large the others may be smaller. */
const LEAST_BESIDE = 44;

/** In a call of two one's own picture lies small in a corner of the other's. */
const SMALL = { upright: { width: 112, height: 150 }, sideways: { width: 176, height: 112 } };
const CORNER = 12;

/** Where the largest `count` tiles of a `width` go, `best` having been chosen. */
const inRows = (
  count: number,
  columns: number,
  { w, h }: { w: number; h: number },
  width: number,
  height: number
): Arrangement => {
  const rows = Math.ceil(count / columns);
  const all = rows * h + GAP * (rows - 1);
  const top = Math.max(0, (height - all) / 2);
  const rects = Array.from({ length: count }, (_, index) => {
    const row = Math.floor(index / columns);
    const inRow = row === rows - 1 ? count - row * columns : columns;
    const left = (width - inRow * w - GAP * (inRow - 1)) / 2;
    return {
      left: left + (index % columns) * (w + GAP),
      top: top + row * (h + GAP),
      width: w,
      height: h,
    };
  });
  return { rects, height: Math.max(height, all) };
};

/** `count` tiles in `width` by `height`, the last row in the middle. */
export const gridOf = (
  count: number,
  width: number,
  height: number,
  least = LEAST
): Arrangement => {
  if (count === 0 || width <= 0 || height <= 0) return { rects: [], height: Math.max(0, height) };
  if (count === 1) return { rects: [{ left: 0, top: 0, width, height }], height };
  const smallest = Math.min(least, height);
  const fits = Array.from({ length: count }, (_, index) => {
    const columns = index + 1;
    const rows = Math.ceil(count / columns);
    const room = {
      w: (width - GAP * (columns - 1)) / columns,
      h: (height - GAP * (rows - 1)) / rows,
    };
    const w = Math.min(room.w, room.h * FLATTEST);
    const h = Math.min(room.h, w / SLIMMEST);
    return { columns, w, h };
  }).filter(({ w, h }) => Math.min(w, h) >= smallest);
  const largest = Math.max(...fits.map(({ w, h }) => w * h));
  const best = fits.find(({ w, h }) => w * h >= largest * CLOSE);
  if (best) return inRows(count, best.columns, best, width, height);
  const scrolled = Math.min(LEAST, height);
  const columns = Math.min(count, Math.max(1, Math.floor((width + GAP) / (scrolled + GAP))));
  const side = Math.min((width - GAP * (columns - 1)) / columns, LEAST * 1.5, height);
  return inRows(count, columns, { w: side, h: side }, width, height);
};

/** The first of `count` tiles with the most room: the others beside it, or below it upright. */
export const largeOf = (count: number, width: number, height: number): Arrangement => {
  if (count <= 1) return { rects: count ? [{ left: 0, top: 0, width, height }] : [], height };
  if (width > height) {
    const side = Math.min(170, width * 0.24);
    const large = { left: 0, top: 0, width: width - side - GAP, height };
    const rest = gridOf(count - 1, side, height, LEAST_BESIDE);
    const moved = rest.rects.map((one) => ({ ...one, left: one.left + large.width + GAP }));
    return { rects: [large, ...moved], height: rest.height };
  }
  const large = {
    left: 0,
    top: 0,
    width,
    height: Math.min(height * 0.62, Math.max(width * 0.75, 200)),
  };
  const below = large.height + GAP;
  const rest = gridOf(count - 1, width, height - below, LEAST_BESIDE);
  const moved = rest.rects.map((one) => ({ ...one, top: one.top + below }));
  return { rects: [large, ...moved], height: rest.height + below };
};

/** The other one, and one's own small picture in the corner, `sideways` or, where it fits, upright. */
export const pairOf = (width: number, height: number, sideways = width > height): Arrangement => {
  const fits = height >= SMALL.upright.height + 2 * CORNER;
  const whole = sideways || !fits ? SMALL.sideways : SMALL.upright;
  // On a stage that is lower still it is as small as that.
  const corner = Math.min(CORNER, height / 10);
  const part = Math.min(1, (height - 2 * corner) / whole.height);
  const small = { width: whole.width * part, height: whole.height * part };
  return {
    rects: [
      { left: 0, top: 0, width, height },
      {
        left: width - small.width - corner,
        top: height - small.height - corner,
        ...small,
      },
    ],
    height,
  };
};
