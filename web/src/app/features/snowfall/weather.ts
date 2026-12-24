import { Chance } from './chance';

/** How fast the front of a gust runs through the window, in pixels a second. */
const FRONT = 620;

type Gust = { from: number; way: 1 | -1; force: number; lasts: number };

/** The wind over the window: it changes slowly, and now and then a gust runs through. */
export class Weather {
  private time: number;

  private readonly turns: number[];

  private gust?: Gust;

  private next: number;

  private breeze = 0;

  private readonly chance: Chance;

  private width = 1;

  constructor(chance: Chance) {
    this.chance = chance;
    this.time = chance() * 600;
    this.turns = [chance() * 6, chance() * 6, chance() * 6];
    this.next = this.time + 11 + chance() * 8;
  }

  step(seconds: number, width: number) {
    this.time += seconds;
    this.width = width;
    const { time, turns } = this;
    this.breeze =
      10 * Math.sin(time * 0.085 + turns[0]) +
      7 * Math.sin(time * 0.037 + turns[1]) +
      3 * Math.sin(time * 0.23 + turns[2]);
    if (this.gust && time > this.gust.from + this.gust.lasts + width / FRONT) this.gust = undefined;
    if (!this.gust && time > this.next) this.blow();
  }

  /** Lets a gust come now. */
  blow(force = 70 + this.chance() * 55) {
    const way = this.breeze + (this.chance() - 0.5) * 16 > 0 ? 1 : -1;
    this.gust = { from: this.time, way, force, lasts: 3.2 + this.chance() * 1.8 };
    this.next = this.time + 30 + this.chance() * 45;
  }

  /** Whether a gust runs through the window. */
  get blows(): boolean {
    return this.gust !== undefined;
  }

  /** How hard the gust blows at `x` now, from -1 to 1. */
  gustAt(x: number): number {
    const { gust, time, width } = this;
    if (!gust) return 0;
    const at = time - gust.from - (gust.way > 0 ? x : width - x) / FRONT;
    if (at <= 0 || at >= gust.lasts) return 0;
    const swell = Math.sin((Math.PI * at) / gust.lasts) ** 0.8;
    return gust.way * swell * (0.85 + 0.15 * Math.sin(at * 8));
  }

  /** The wind at a place, in pixels a second: positive to the right. */
  at(x: number, y: number): number {
    const { time, gust } = this;
    const eddy = Math.sin(x * 0.0052 + time * 0.31) * Math.sin(y * 0.0071 - time * 0.23);
    return this.breeze + 9 * eddy + (gust ? gust.force * this.gustAt(x) : 0);
  }
}
