import { rolling } from './chance';
import { Drift, STEP } from './drift';

/** Less snow than this is not drawn. */
const LEAST = 0.4;

const say = (value: number) => Math.round(value * 10) / 10;

type Point = [x: number, y: number];

/** Leaves out the columns that a line between their neighbors gives as well. */
const thinned = (points: Point[]): Point[] => {
  const kept = [points[0]];
  let last = 0;
  for (let index = 1; index < points.length - 1; index += 1) {
    const [, before] = points[index - 1];
    const [, now] = points[index];
    const [, after] = points[index + 1];
    if (Math.abs(before - 2 * now + after) > 0.1 || index - last >= 6) {
      kept.push(points[index]);
      last = index;
    }
  }
  if (points.length > 1) kept.push(points[points.length - 1]);
  return kept;
};

/** A soft line through the points, from the first to the last. */
const soft = (points: Point[]): string => {
  let line = '';
  for (let index = 1; index < points.length - 1; index += 1) {
    const [x, y] = points[index];
    const [nextX, nextY] = points[index + 1];
    line += `Q${say(x)} ${say(y)} ${say((x + nextX) / 2)} ${say((y + nextY) / 2)}`;
  }
  const [x, y] = points[points.length - 1];
  return `${line}L${say(x)} ${say(y)}`;
};

export type Outline = {
  /** All of the snow, down to the edge it lies on: seen in the shade. */
  back: string;
  /** What of it lies in front, in the light: a lower heap of its own. */
  front: string;
};

/**
 * The heap as paths whose origin is the upper left corner of the box it lies
 * on. `sunk` is how far they reach behind the box's edge.
 */
export const outlineOf = (drift: Drift, sunk: number, seed: number): Outline => {
  const { high } = drift;
  const outline = { back: '', front: '' };
  let from = -1;
  for (let index = 0; index <= high.length; index += 1) {
    const there = index < high.length && high[index] >= LEAST;
    if (there && from < 0) from = index;
    if (!there && from >= 0) {
      const first = Math.max(0, from - 1);
      const end = Math.min(high.length - 1, index);
      const back: Point[] = [];
      const front: Point[] = [];
      let bottom = '';
      for (let column = first; column <= end; column += 1) {
        const x = Math.min(column * STEP, drift.edge.width);
        const under = drift.below(column);
        const snow = column < from || column >= index ? 0 : high[column];
        back.push([x, under - snow]);
        front.push([x, under - snow * (0.46 + 0.4 * rolling(seed, x, 46))]);
        if (column === first || column === end || (column - first) % 4 === 0 || under > 0) {
          bottom = `L${say(x)} ${say(under + sunk)}${bottom}`;
        }
      }
      const heap = (points: Point[]) =>
        `M${say(points[0][0])} ${say(points[0][1])}${soft(thinned(points))}${bottom}Z`;
      outline.back += heap(back);
      outline.front += heap(front);
      from = -1;
    }
  }
  return outline;
};
