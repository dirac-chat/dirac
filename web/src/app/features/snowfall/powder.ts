import { Chance } from './chance';
import { Ground } from './fall';
import { Weather } from './weather';

const GRAVITY = 420;

/** Snow that came loose and falls on until it meets another edge. */
export class Powder {
  x: Float32Array;

  y: Float32Array;

  /** In square pixels, as heaps count their snow. */
  size: Float32Array;

  /** From 0 to 1: how much of it is seen. */
  shown: Float32Array;

  count = 0;

  private vx: Float32Array;

  private vy: Float32Array;

  private readonly most: number;

  private readonly chance: Chance;

  constructor(most: number, chance: Chance) {
    this.most = most;
    this.chance = chance;
    this.x = new Float32Array(most);
    this.y = new Float32Array(most);
    this.size = new Float32Array(most);
    this.shown = new Float32Array(most);
    this.vx = new Float32Array(most);
    this.vy = new Float32Array(most);
  }

  add(x: number, y: number, vx: number, vy: number, size: number) {
    if (this.count >= this.most) return;
    const index = this.count;
    this.count += 1;
    this.x[index] = x;
    this.y[index] = y;
    this.vx[index] = vx;
    this.vy[index] = vy;
    this.size[index] = size;
    this.shown[index] = 1;
  }

  step(seconds: number, weather: Weather, height: number, ground: Ground) {
    const fade = Math.min(1, seconds * 14);
    for (let index = this.count - 1; index >= 0; index -= 1) {
      const size = this.size[index];
      const from = this.y[index];
      const x = this.x[index];
      // The finer it is, the more it hangs in the air.
      const most = 60 + size * 9;
      const wind = weather.at(x, from) * 1.1 + (this.chance() - 0.5) * 60;
      this.vx[index] += (wind - this.vx[index]) * Math.min(1, seconds * 2.4);
      this.vy[index] += GRAVITY * seconds;
      if (this.vy[index] > most) {
        this.vy[index] += (most - this.vy[index]) * Math.min(1, seconds * 9);
      }
      const y = from + this.vy[index] * seconds;
      this.x[index] = x + this.vx[index] * seconds;
      this.y[index] = y;
      const seen = ground.quiet(this.x[index], y) ? 0 : 1;
      this.shown[index] += (seen - this.shown[index]) * fade;
      if (y > height + 6 || (y > from && ground.takes(this.x[index], from, y, -size))) {
        this.count -= 1;
        [this.x, this.y, this.vx, this.vy, this.size, this.shown].forEach((row) => {
          // eslint-disable-next-line no-param-reassign
          row[index] = row[this.count];
        });
      }
    }
  }
}
