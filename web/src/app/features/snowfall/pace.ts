/** How the snow moves: slowly, as nearly always, in a gust, or as powder that flies. */
export type Air = 'calm' | 'windy' | 'wild';

/**
 * What a machine is asked for, from the most to the least: how many frames a
 * second, by how quickly the snow moves; which share of the flakes; how many
 * pixels of a canvas for one of the page's. A flake in calm air moves so
 * little that twenty show it as evenly as more would.
 */
const STEPS = [
  { calm: 20, windy: 30, wild: 60, share: 1, scale: 2 },
  { calm: 20, windy: 30, wild: 30, share: 0.8, scale: 1.5 },
  { calm: 20, windy: 20, wild: 30, share: 0.6, scale: 1.25 },
  { calm: 20, windy: 20, wild: 20, share: 0.35, scale: 1 },
  { calm: 15, windy: 15, wild: 15, share: 0.2, scale: 0.8 },
  // Snow lies, and none falls.
  { calm: 10, windy: 10, wild: 10, share: 0, scale: 0.8 },
];
const LEAST = STEPS.length - 1;
/** Where a phone or a battery starts, and never gets above. */
const SPARING = 2;

/** How much of the page's time the snow may take: its own work, and with what the browser adds. */
const OWN = 0.08;
const WHOLE = 0.18;
/** How often it is judged. */
const JUDGED_MS = 1500;
/** How many frames may come late, as a share, and how many times in a row they do before it counts. */
const LATE = 0.3;
const LATE_TIMES = 2;
/** How long all has to go well before more is asked for: longer each time that was too much. */
const WELL_MS = 10_000;
const MOST_WELL_MS = 10 * 60_000;

/**
 * Finds how much snow this machine takes. It lowers the number of flakes and
 * frames as soon as a frame costs too much, or when frames keep coming late,
 * and tries more again after a time without trouble.
 */
export class Pace {
  private step: number;

  private best: number;

  private readonly ratio: number;

  // What was seen since it was judged last.
  private frames = 0;

  private cost = 0;

  private late = 0;

  private time = 0;

  private whole: number[] = [];

  private lateTimes = 0;

  private well = 0;

  private wait = WELL_MS;

  /** Whether more was asked for the last time, and not yet long enough to tell. */
  private trying = false;

  private restsSince = 0;

  constructor(sparing: boolean, ratio = globalThis.devicePixelRatio || 1) {
    this.best = sparing ? SPARING : 0;
    this.step = this.best;
    this.ratio = ratio;
  }

  /** How far apart frames are, in milliseconds. */
  every(air: Air): number {
    return 1000 / STEPS[this.step][air];
  }

  /** How many of the flakes there are, as a share. */
  get share(): number {
    return STEPS[this.step].share;
  }

  /** How many pixels of a canvas make one of the page's. */
  get scale(): number {
    return Math.min(this.ratio, STEPS[this.step].scale);
  }

  /** Whether less than all is asked for: there is nothing to spare. */
  get lowered(): boolean {
    return this.step > 0;
  }

  spare(on: boolean) {
    this.best = on ? SPARING : 0;
    this.step = Math.max(this.step, this.best);
  }

  /** A frame of the snow alone took so many milliseconds with all the browser does for it. */
  took(whole: number) {
    this.whole.push(whole);
  }

  /**
   * One frame took `cost` of the page's time and came `since` the last one,
   * both in milliseconds, where `every` was asked for. `busy`: something else
   * moved too, and may be why it was late. Tells whether something else is
   * asked for from now on.
   */
  note(
    cost: number,
    since: number,
    every: number,
    busy: boolean,
    now = performance.now()
  ): boolean {
    this.frames += 1;
    this.cost += cost;
    this.time += since;
    if (!busy && since > every * 1.6 + 6) this.late += 1;
    if (this.time < JUDGED_MS || this.frames < 12) return false;
    const { time, frames } = this;
    const late = this.late / frames;
    // The one in the middle: what else the page did in some of them does not count.
    const whole = this.whole.sort((one, other) => one - other)[Math.floor(this.whole.length / 2)];
    const over = Math.max(this.cost / OWN, ((whole ?? 0) * frames) / WHOLE) / time;
    this.frames = 0;
    this.cost = 0;
    this.late = 0;
    this.time = 0;
    this.whole = [];
    this.lateTimes = late > LATE ? this.lateTimes + 1 : 0;
    const before = this.step;
    if (over > 1 || this.lateTimes >= LATE_TIMES) {
      if (this.trying) this.wait = Math.min(MOST_WELL_MS, this.wait * 3);
      this.step = Math.min(LEAST, this.step + (over > 3 || late > 0.8 ? 2 : 1));
      this.trying = false;
      this.lateTimes = 0;
      this.well = 0;
      if (this.step === LEAST) this.restsSince = now;
    } else {
      this.well += time;
      if (this.well >= WELL_MS) this.trying = false;
      if (this.well >= this.wait && this.step > this.best) this.more();
    }
    return this.step !== before;
  }

  /** None fell for a while: it tries a few flakes again. */
  again(now: number) {
    if (this.step === LEAST && now - this.restsSince > this.wait * 3) this.more();
  }

  private more() {
    this.step -= 1;
    this.trying = true;
    this.well = 0;
  }
}
