/** The longer side of the picture a look is taken from, in pixels. */
export const LOOK_SIDE = 48;
const CELLS = 14;
const GRID = CELLS * CELLS * 3;

/**
 * How a small picture looks, in two coarse grids on white: placed by what of
 * it is not see-through, and by what differs from its background. Two files
 * of one picture come out nearly alike, whatever their size, format or border.
 */
export type PictureLook = [Uint8Array, Uint8Array];

type Pixels = { data: ArrayLike<number>; width: number; height: number };

/** The picture on white, its values from 0 to 255, three to a pixel. */
const onWhite = ({ data, width, height }: Pixels): Float32Array => {
  const white = new Float32Array(width * height * 3);
  for (let at = 0; at < width * height; at += 1) {
    const alpha = data[at * 4 + 3] / 255;
    for (let part = 0; part < 3; part += 1) {
      white[at * 3 + part] = data[at * 4 + part] * alpha + 255 * (1 - alpha);
    }
  }
  return white;
};

const apart = (a: Float32Array, atA: number, b: Float32Array, atB: number): number =>
  Math.max(
    Math.abs(a[atA] - b[atB]),
    Math.abs(a[atA + 1] - b[atB + 1]),
    Math.abs(a[atA + 2] - b[atB + 2])
  );

/**
 * The grid with the middle and the spread of `weights` always at the same
 * place and size: those hardly change where edges move by a pixel or two.
 */
const placed = (
  white: Float32Array,
  width: number,
  height: number,
  weights?: Float32Array
): Uint8Array => {
  let sum = 0;
  let x = 0;
  let y = 0;
  let square = 0;
  if (weights) {
    for (let row = 0; row < height; row += 1) {
      for (let column = 0; column < width; column += 1) {
        const weight = weights[row * width + column];
        sum += weight;
        x += weight * (column + 0.5);
        y += weight * (row + 0.5);
        square += weight * ((column + 0.5) ** 2 + (row + 0.5) ** 2);
      }
    }
  }
  let middle = [width / 2, height / 2];
  let half = Math.max(width, height) / 2;
  if (sum > (width * height) / 100) {
    middle = [x / sum, y / sum];
    const spread = (square / sum - middle[0] ** 2 - middle[1] ** 2) / 2;
    // So a filled square has the place it has without weights.
    half = Math.sqrt(3 * Math.max(1, spread));
  }
  const scale = CELLS / 2 / half;
  const total = new Float32Array(GRID);
  const share = new Float32Array(CELLS * CELLS);
  for (let row = 0; row < height; row += 1) {
    const toY = (row + 0.5 - middle[1]) * scale + CELLS / 2 - 0.5;
    const top = Math.floor(toY);
    for (let column = 0; column < width; column += 1) {
      const toX = (column + 0.5 - middle[0]) * scale + CELLS / 2 - 0.5;
      const left = Math.floor(toX);
      const from = (row * width + column) * 3;
      for (let corner = 0; corner < 4; corner += 1) {
        const cellX = left + (corner % 2);
        const cellY = top + (corner > 1 ? 1 : 0);
        if (cellX >= 0 && cellX < CELLS && cellY >= 0 && cellY < CELLS) {
          const part = (1 - Math.abs(toX - cellX)) * (1 - Math.abs(toY - cellY));
          const cell = cellY * CELLS + cellX;
          share[cell] += part;
          total[cell * 3] += white[from] * part;
          total[cell * 3 + 1] += white[from + 1] * part;
          total[cell * 3 + 2] += white[from + 2] * part;
        }
      }
    }
  }
  // Beyond the picture's edge there is white, as in a border of its own.
  const full = 1 / scale ** 2;
  const grid = new Uint8Array(GRID);
  for (let at = 0; at < GRID; at += 1) {
    const reached = share[Math.floor(at / 3)];
    const missing = Math.max(0, full - reached);
    grid[at] = Math.round((total[at] + missing * 255) / (reached + missing));
  }
  return grid;
};

/** Undefined for a picture with nothing in it to tell it by, such as an empty first frame. */
export const lookOf = (pixels: Pixels): PictureLook | undefined => {
  const { data, width, height } = pixels;
  const count = width * height;
  const white = onWhite(pixels);
  const seen = new Float32Array(count);
  const differing = new Float32Array(count);
  let least = 255;
  let most = 0;
  let through = 0;
  for (let at = 0; at < count; at += 1) {
    seen[at] = data[at * 4 + 3] / 255;
    if (seen[at] < 0.5) through += 1;
    differing[at] = Math.min(1, Math.max(0, apart(white, at * 3, white, 0) - 12) / 48);
    least = Math.min(least, white[at * 3], white[at * 3 + 1], white[at * 3 + 2]);
    most = Math.max(most, white[at * 3], white[at * 3 + 1], white[at * 3 + 2]);
  }
  if (most - least < 24) return undefined;
  const corners = [0, width - 1, count - width, count - 1].map((at) => at * 3);
  const framed = corners.every((at) => apart(white, at, white, 0) < 16);
  return [
    placed(white, width, height, through > count / 50 ? seen : undefined),
    placed(white, width, height, framed ? differing : undefined),
  ];
};

const WORST = 2;

/** Up to here two looks are taken for one picture (measured on 2,229 pictures of five sets). */
const NEAR = 25;

/**
 * How far two looks are apart, from 0 to 255: where they differ most, not on
 * the whole. Faces of one set differ in a mouth, and only there.
 */
export const lookDistance = (a: PictureLook, b: PictureLook): number =>
  Math.min(
    ...a.map((grid, which) => {
      const other = b[which];
      const worst = new Array<number>(WORST).fill(0);
      for (let at = 0; at < GRID; at += 3) {
        let cell = 0;
        for (let part = at; part < at + 3; part += 1) {
          cell = Math.max(cell, Math.abs(grid[part] - other[part]));
        }
        if (cell > worst[0]) {
          worst[0] = cell;
          worst.sort((one, two) => one - two);
        }
      }
      return worst.reduce((sum, cell) => sum + cell, 0) / WORST;
    })
  );

export const looksAlike = (distance: number): boolean => distance <= NEAR;
