import { Chance } from './chance';
import { Weather } from './weather';

/** From the back to the front: only what falls in the middle meets the edges. */
export const FAR = 0;
export const MIDDLE = 1;
export const NEAR = 2;

/** What falling snow can come to lie on. */
export type Ground = {
  /** Takes a flake that comes down at `x` from `above` to `y`, or lets it pass. */
  takes: (x: number, above: number, y: number, size: number) => boolean;
  /** Whether words stand there: no snow is seen behind them. */
  quiet: (x: number, y: number) => boolean;
};

/** A push of the air at a place, that reaches so far. */
export type Push = { x: number; y: number; reach: number; vx: number; vy: number };

/** How many flakes of each depth a window of a million square pixels has. */
const PLENTY = [320, 265, 25];
const ALL = PLENTY.reduce((sum, count) => sum + count, 0);
/** A window as small as a phone's has at least this many. */
const LEAST = 280;
/** How wide the strips of the window are of which it is known how much of them words fill. */
export const STRIP = 32;
/** How much of the wind each depth takes, and how soon. */
const PULL = [0.45, 0.85, 1.25];
const REACTS = [0.9, 1.5, 1.1];

/** Of so many flakes one looks for words in each step. */
const TURNS = 2;
/** How quickly each depth fades as it comes behind words, in shares a second. */
const FADES = [7, 7, 2.5];

/** The falling snow: a set number of flakes that begin again above once they are gone. */
export class Fall {
  x: Float32Array;

  y: Float32Array;

  /** The radius, in pixels. */
  size: Float32Array;

  depth: Uint8Array;

  angle: Float32Array;

  /** From 0 to 1: how much of it is seen. */
  shown: Float32Array;

  /** Whether it is a crystal, or a round flake. */
  crystal: Uint8Array;

  count = 0;

  /** How much of each strip of the window words fill, from 0 to 1. */
  crowded: ArrayLike<number> = [];

  private vx: Float32Array;

  private kickX: Float32Array;

  private kickY: Float32Array;

  private speed: Float32Array;

  private phase: Float32Array;

  private rate: Float32Array;

  private swing: Float32Array;

  private spin: Float32Array;

  private width = 1;

  private height = 1;

  /** Whose turn it is to look for words. */
  private turn = 0;

  private readonly most: number;

  private readonly chance: Chance;

  constructor(most: number, chance: Chance) {
    const row = () => new Float32Array(most);
    this.most = most;
    this.chance = chance;
    this.x = row();
    this.y = row();
    this.size = row();
    this.angle = row();
    this.shown = row();
    this.vx = row();
    this.kickX = row();
    this.kickY = row();
    this.speed = row();
    this.phase = row();
    this.rate = row();
    this.swing = row();
    this.spin = row();
    this.depth = new Uint8Array(most);
    this.crystal = new Uint8Array(most);
  }

  /** How many flakes a window of this size has, at this `share` of plenty. */
  wanted(share: number): number {
    const area = (this.width * this.height) / 1_000_000;
    return Math.min(this.most, Math.round(Math.max(LEAST, ALL * area) * share));
  }

  /** The window has another size: the snow is all over it at once. */
  resize(width: number, height: number) {
    for (let index = 0; index < this.count; index += 1) {
      this.x[index] *= width / this.width;
      this.y[index] *= height / this.height;
    }
    this.width = width;
    this.height = height;
  }

  /** Adds a flake: above the window, or anywhere in it. */
  add(anywhere = false) {
    if (this.count >= this.most) return;
    const index = this.count;
    this.count += 1;
    // The depths follow each other so that any number of flakes has its share of each.
    const place = (index * 0.618_034) % 1;
    let depth = MIDDLE;
    if (place < PLENTY[FAR] / ALL) depth = FAR;
    else if (place > 1 - PLENTY[NEAR] / ALL) depth = NEAR;
    this.depth[index] = depth;
    this.begin(index);
    if (anywhere) this.y[index] = this.chance() * this.height;
  }

  /** Where a flake comes down: behind words it is hardly seen, so more fall beside them. */
  private somewhere(): number {
    const { chance, width, crowded } = this;
    const one = chance() * (width + 160) - 80;
    const other = chance() * (width + 160) - 80;
    const words = (x: number) => crowded[Math.floor(x / STRIP)] ?? 0;
    return words(other) < words(one) - 0.1 ? other : one;
  }

  private begin(index: number) {
    const { chance } = this;
    const depth = this.depth[index];
    const luck = chance();
    this.crystal[index] = depth === MIDDLE && chance() < 0.16 ? 1 : 0;
    if (depth === FAR) {
      this.size[index] = 0.7 + luck * 0.65;
      this.speed[index] = 15 + luck * 12;
    } else if (depth === MIDDLE) {
      this.size[index] = this.crystal[index] ? 3.8 + luck * 2.6 : 1.2 + luck * luck * 1.9;
      this.speed[index] = 30 + luck * 20;
    } else {
      this.size[index] = 10 + luck * 11;
      this.speed[index] = 58 + luck * 34;
    }
    this.phase[index] = chance() * Math.PI * 2;
    this.rate[index] = (0.5 + chance() * 0.9) * (depth === FAR ? 0.7 : 1);
    this.swing[index] = [4, 11, 15][depth] * (0.5 + chance());
    this.spin[index] = (chance() - 0.5) * 1.3;
    this.angle[index] = chance() * Math.PI;
    this.x[index] = this.somewhere();
    this.y[index] = -this.size[index] - chance() * 60;
    this.vx[index] = 0;
    this.kickX[index] = 0;
    this.kickY[index] = 0;
    this.shown[index] = 1;
  }

  /** Lets a flake go: the last one takes its place. */
  private drop(index: number) {
    this.count -= 1;
    const from = this.count;
    if (from === index) return;
    [
      this.x,
      this.y,
      this.size,
      this.depth,
      this.angle,
      this.shown,
      this.crystal,
      this.vx,
      this.kickX,
      this.kickY,
      this.speed,
      this.phase,
      this.rate,
      this.swing,
      this.spin,
    ].forEach((row) => {
      // eslint-disable-next-line no-param-reassign
      row[index] = row[from];
    });
  }

  step(seconds: number, weather: Weather, pushes: Push[], wanted: number, ground: Ground) {
    const calm = Math.exp(-seconds * 1.7);
    const fades = FADES.map((rate) => Math.min(1, seconds * rate * TURNS));
    this.turn = (this.turn + 1) % TURNS;
    for (let index = this.count - 1; index >= 0; index -= 1) {
      const depth = this.depth[index];
      const size = this.size[index];
      const from = this.y[index];
      let x = this.x[index];
      this.phase[index] += this.rate[index] * seconds;
      const phase = this.phase[index];
      const wind = weather.at(x, from) * PULL[depth] + this.swing[index] * Math.cos(phase);
      this.vx[index] += (wind - this.vx[index]) * Math.min(1, seconds * REACTS[depth]);
      for (let each = 0; each < pushes.length; each += 1) {
        const push = pushes[each];
        const far = (x - push.x) ** 2 + (from - push.y) ** 2;
        if (far < push.reach * push.reach) {
          const near = (1 - Math.sqrt(far) / push.reach) * PULL[depth];
          this.kickX[index] += push.vx * near;
          this.kickY[index] += push.vy * near;
        }
      }
      this.kickX[index] *= calm;
      this.kickY[index] *= calm;
      x += (this.vx[index] + this.kickX[index]) * seconds;
      const y =
        from + (this.speed[index] * (1 + 0.22 * Math.sin(phase * 2)) + this.kickY[index]) * seconds;
      this.angle[index] += this.spin[index] * seconds * (1 + Math.abs(this.vx[index]) / 40);
      if (x < -90) x += this.width + 180;
      else if (x > this.width + 90) x -= this.width + 180;
      this.x[index] = x;
      this.y[index] = Math.max(-140, y);
      if (index % TURNS === this.turn) {
        const seen = ground.quiet(x, y) ? 0 : 1;
        this.shown[index] += (seen - this.shown[index]) * fades[depth];
      }
      const landed = depth === MIDDLE && y > from && ground.takes(x, from, y, size);
      if (landed || y > this.height + size + 4) {
        if (this.count > wanted) this.drop(index);
        else this.begin(index);
      }
    }
  }
}
