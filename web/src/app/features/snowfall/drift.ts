import { Chance, rolling } from './chance';

/** How far apart the columns stand that a heap is made of, in CSS pixels. */
export const STEP = 2;

/** Snow holds on slopes up to this steep, and while it slides on these only. */
const STEEP = 0.85;
const SLIDING = 0.35;
/** How fast the marks of single flakes soften, in square pixels a second, and which bends stay. */
const SOFTEN = 1.5;
const SOFT = 0.12;
/** How long snow above its limit takes to sink into it, in seconds. */
const SINK = 5;
/** The largest piece that comes loose, in square pixels. */
const PIECE = 13;

/** A piece of snow that came loose: `up` from the edge, `size` in square pixels. */
export type Crumb = { x: number; up: number; size: number };

/** The edge as the snow on it knows it. */
export type Shape = {
  width: number;
  /** The radius of the box's upper corners. */
  corner: number;
  /** How high snow may lie on it at most. */
  most: number;
  /** How high it lies between its hills, as a share; below 0 the edge is bare in between. */
  bare?: number;
  /** Where less room is over it: words stand close above. */
  low?: { from: number; to: number; room: number }[];
};

const sameLow = (one: Shape['low'], other: Shape['low']) =>
  JSON.stringify(one ?? []) === JSON.stringify(other ?? []);

/**
 * The snow on the upper edge of one box: columns of snow side by side. It
 * takes what lands, never above a soft uneven line of its own, slides where
 * it gets too steep, and gives what comes loose as crumbs.
 */
export class Drift {
  high = new Float32Array(0);

  edge: Shape = { width: 0, corner: 0, most: 0 };

  /** Another one whenever it looks different. */
  version = 0;

  private limit = new Float32Array(0);

  /** How far the rounded corners lie under the edge. */
  private under = new Float32Array(0);

  private sliding = 0;

  private readonly seed: number;

  constructor(edge: Shape, seed: number) {
    this.seed = seed;
    this.fit(edge);
  }

  /** The snow there is, in square pixels. */
  get mass(): number {
    let sum = 0;
    for (let index = 0; index < this.high.length; index += 1) sum += this.high[index];
    return sum * STEP;
  }

  /** What it holds when it is full. */
  get room(): number {
    let sum = 0;
    for (let index = 0; index < this.limit.length; index += 1) sum += this.limit[index];
    return sum * STEP;
  }

  /** The height of the snow at `x`, over the edge (below it on a rounded corner). */
  at(x: number): number {
    const place = x / STEP;
    const left = Math.floor(place);
    if (left < 0 || left >= this.high.length - 1) return -Infinity;
    const part = place - left;
    const height = (index: number) => this.high[index] - this.under[index];
    return height(left) * (1 - part) + height(left + 1) * part;
  }

  /** How far under the edge the box begins at this column. */
  below(index: number): number {
    return this.under[index];
  }

  /**
   * Gives the edge another size. `shift` is how far its left end moved to the
   * right; the snow stays where it lies, and what lost its ground comes loose.
   * Where the edge is new it lies as high as on the rest.
   */
  fit(edge: Shape, shift = 0): Crumb[] {
    const same =
      Math.abs(edge.width - this.edge.width) < 1 &&
      edge.corner === this.edge.corner &&
      Math.abs(edge.most - this.edge.most) < 0.5 &&
      sameLow(edge.low, this.edge.low);
    if (same && Math.abs(shift) < 1) return [];
    const { width, corner, most, bare = 0.24 } = edge;
    this.edge = { ...edge };
    const count = Math.max(2, Math.round(width / STEP) + 1);
    const limit = new Float32Array(count);
    const under = new Float32Array(count);
    // On a rounded corner it holds as far as the corner is not too steep.
    const start = corner * 0.45;
    const round = Math.max(1, Math.min(most * 2.4, width / 2 - start));
    for (let index = 0; index < count; index += 1) {
      const x = index * STEP;
      const end = Math.min(x, width - x);
      const cut = Math.max(0, corner - end);
      under[index] = corner - Math.sqrt(Math.max(0, corner * corner - cut * cut));
      const rise = Math.min(1, Math.max(0, (end - start) / round));
      const hills =
        Math.max(0, bare + (1 - bare) * rolling(this.seed, x, 74) ** 1.25) *
        (0.8 + 0.2 * rolling(this.seed + 1, x, 25));
      let room = most * Math.sqrt(1 - (1 - rise) ** 2) * hills;
      edge.low?.forEach((place) => {
        const away = Math.max(0, place.from - x, x - place.to);
        room = Math.min(room, place.room + away * 0.7);
      });
      limit[index] = Math.max(0, room);
    }
    const before = this.high;
    const { mass, room: held } = this;
    const high = new Float32Array(count);
    const crumbs: Crumb[] = [];
    const moved = Math.round(shift / STEP);
    let fallen = 0;
    for (let index = 0; index < before.length; index += 1) {
      const to = index - moved;
      if (to >= 0 && to < count) high[to] = before[index];
      else {
        fallen += before[index] * STEP;
        if (fallen >= PIECE || (index === before.length - 1 && fallen > 1)) {
          crumbs.push({ x: to * STEP, up: before[index] / 2, size: Math.min(PIECE, fallen) });
          fallen = 0;
        }
      }
    }
    if (mass > 0 && held > 0) {
      const full = Math.min(1, mass / held);
      for (let index = 0; index < count; index += 1) {
        if (index + moved < 0 || index + moved >= before.length) high[index] = limit[index] * full;
      }
    }
    this.high = high;
    this.limit = limit;
    this.under = under;
    this.version += 1;
    return crumbs;
  }

  /** Lets it lie as after hours of snow: `share` of what it holds. */
  fill(share: number) {
    for (let index = 0; index < this.high.length; index += 1) {
      this.high[index] = Math.max(this.high[index], this.limit[index] * share);
    }
    this.version += 1;
  }

  /** A flake or crumb lands at `x` and stays there. What is too much sinks in. */
  land(x: number, size: number) {
    const place = x / STEP;
    const middle = Math.round(place);
    if (middle < 0 || middle >= this.high.length) return;
    const limit = this.limit[middle];
    if (limit <= 0.2) return;
    const free = Math.min(1, Math.max(0.12, 1.5 * (1 - this.high[middle] / limit)));
    // A flake spreads over a few columns, highest in the middle.
    const reach = size > 9 ? 4 : 3;
    const share = (index: number) => 1 + Math.cos((Math.PI * (index - place)) / (reach + 0.5));
    let shares = 0;
    for (let index = middle - reach; index <= middle + reach; index += 1) shares += share(index);
    for (let index = middle - reach; index <= middle + reach; index += 1) {
      if (index >= 0 && index < this.high.length && this.limit[index] > 0.2) {
        this.high[index] += (size * free * share(index)) / shares / STEP;
      }
    }
    this.version += 1;
  }

  /** Whether snow holds on this column, and no corner is under it. */
  private flat(index: number): boolean {
    return this.limit[index] > 0.2 && this.under[index] === 0;
  }

  /** The box was moved: for a moment the snow slides on gentler slopes too. */
  jolt() {
    this.sliding = 0.7;
  }

  /**
   * Lets the snow settle for some time: what lies too steep slides, single
   * flakes soften, what is above the limit sinks in. With `melt` it goes away,
   * so many times what it holds in a second. Tells whether it is at rest.
   */
  settle(seconds: number, melt = 0): boolean {
    const { high, under, limit } = this;
    const last = high.length - 1;
    const steep = (this.sliding > 0 ? SLIDING : STEEP) * STEP;
    this.sliding = Math.max(0, this.sliding - seconds);
    let moved = 0;
    for (let pass = 0; pass < 3; pass += 1) {
      for (let step = 0; step < last; step += 1) {
        const index = pass % 2 === 0 ? step : last - 1 - step;
        const fall = high[index] - under[index] - high[index + 1] + under[index + 1];
        if (Math.abs(fall) > steep) {
          const from = fall > 0 ? index : index + 1;
          const to = fall > 0 ? index + 1 : index;
          const slide = Math.min(high[from], (Math.abs(fall) - steep) * 0.4);
          high[from] -= slide;
          // Past the round of a corner it falls off.
          if (limit[to] > 0.2 || under[to] === 0) high[to] += slide;
          moved += slide;
        }
      }
    }
    const soften = Math.min(0.4, (SOFTEN * seconds) / (STEP * STEP));
    const sink = 1 - Math.exp(-seconds / SINK);
    let before = high[0];
    for (let index = 0; index <= last; index += 1) {
      const now = high[index];
      const next = index < last ? high[index + 1] : now;
      let then = now;
      const flat = this.flat(index - 1) && this.flat(index) && this.flat(index + 1);
      const bend = flat ? before - 2 * now + next : 0;
      if (Math.abs(bend) > SOFT) then += soften * (bend - Math.sign(bend) * SOFT);
      if (limit[index] <= 0.2) then = Math.min(then, now) * (1 - sink);
      else if (then > limit[index]) then -= (then - limit[index]) * sink;
      if (melt > 0) {
        const uneven = 0.6 + 0.4 * rolling(this.seed + 2, index * STEP, 13);
        then -= melt * this.edge.most * seconds * uneven;
      }
      then = Math.max(0, then);
      moved += Math.abs(then - now);
      high[index] = then;
      before = now;
    }
    if (moved > 0.02) this.version += 1;
    return moved < 0.02 && this.sliding === 0;
  }

  /**
   * Shakes loose up to `share` of the snow between `from` and `to`, the upper
   * part of it first, in at most `most` crumbs.
   */
  shake(share: number, chance: Chance, most = 24, from = 0, to = this.edge.width): Crumb[] {
    const first = Math.max(0, Math.floor(from / STEP));
    const end = Math.min(this.high.length - 1, Math.ceil(to / STEP));
    let mass = 0;
    for (let index = first; index <= end; index += 1) mass += this.high[index] * STEP;
    const taken = mass * Math.min(1, share);
    if (taken < 2) return [];
    // Pieces of all sizes, more of them where more snow lies.
    const count = Math.min(most, Math.ceil(taken / (PIECE * 0.6)));
    const piece = Math.min(PIECE, taken / count);
    const places = Array.from({ length: count }, () => chance() * mass).sort((a, b) => a - b);
    const crumbs: Crumb[] = [];
    let sum = 0;
    let next = 0;
    for (let index = first; index <= end; index += 1) {
      sum += this.high[index] * STEP;
      while (next < count && places[next] <= sum) {
        next += 1;
        const luck = chance();
        crumbs.push({
          x: index * STEP + (chance() - 0.5) * STEP,
          up: Math.max(0.5, this.high[index] * (0.25 + 1.1 * chance()) - this.under[index]),
          size: piece * (0.3 + 1.4 * luck * luck),
        });
      }
    }
    const lost = Math.min(1, crumbs.reduce((all, { size }) => all + size, 0) / Math.max(1, mass));
    const rest = share >= 1 ? 0 : 1 - lost;
    for (let index = first; index <= end; index += 1) this.high[index] *= rest;
    if (crumbs.length > 0) this.version += 1;
    return crumbs;
  }
}
