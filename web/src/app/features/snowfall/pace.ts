/** What a machine is asked for, from the most to the least. */
const STEPS = [
  { every: 1000 / 60, share: 1, scale: 2 },
  { every: 1000 / 40, share: 0.85, scale: 1.4 },
  { every: 1000 / 30, share: 0.6, scale: 1 },
  { every: 1000 / 24, share: 0.35, scale: 0.8 },
  { every: 1000 / 20, share: 0.2, scale: 0.7 },
  // Snow lies, and none falls.
  { every: 1000 / 10, share: 0, scale: 0.7 },
];
const LEAST = STEPS.length - 1;
/** Where a phone or a battery starts, and never gets above. */
const SPARING = 2;

/** How much of a frame the snow may take of the page's own time, in milliseconds. */
const BUDGET_MS = 2;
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
  get every(): number {
    return STEPS[this.step].every;
  }

  /** How many of the flakes there are, as a share. */
  get share(): number {
    return STEPS[this.step].share;
  }

  /** How many pixels of a canvas make one of the page's. */
  get scale(): number {
    return Math.min(this.ratio, STEPS[this.step].scale);
  }

  spare(on: boolean) {
    this.best = on ? SPARING : 0;
    this.step = Math.max(this.step, this.best);
  }

  /**
   * One frame took `cost` of the page's time and came `since` the last one,
   * both in milliseconds. `busy`: something else moved too, and may be why it
   * was late. Tells whether something else is asked for from now on.
   */
  note(cost: number, since: number, busy: boolean, now = performance.now()): boolean {
    this.frames += 1;
    this.cost += cost;
    this.time += since;
    if (!busy && since > this.every * 1.6 + 6) this.late += 1;
    if (this.time < JUDGED_MS || this.frames < 12) return false;
    const each = this.cost / this.frames;
    const late = this.late / this.frames;
    const { time } = this;
    this.frames = 0;
    this.cost = 0;
    this.late = 0;
    this.time = 0;
    this.lateTimes = late > LATE ? this.lateTimes + 1 : 0;
    const before = this.step;
    if (each > BUDGET_MS || this.lateTimes >= LATE_TIMES) {
      if (this.trying) this.wait = Math.min(MOST_WELL_MS, this.wait * 3);
      this.step = Math.min(LEAST, this.step + (each > BUDGET_MS * 3 || late > 0.8 ? 2 : 1));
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
