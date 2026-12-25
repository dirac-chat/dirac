import type { CaptureAnswer } from './frameDevices';

/** Why the call does not get a device. */
export type Refusal = Exclude<CaptureAnswer, 'given'>;

/** How long after its key a device may still come on, or go off, because of it. */
const KEY_PATIENCE_MS = 10_000;

/** Element Call's keys: `m` and `v` switch a device over, the space bar is held to talk. */
export type DeviceKey = 'switch' | 'down' | 'up';

/**
 * The microphone or the camera of a call. What Element Call reports is what
 * shows; what the user last asked for, their choice, decides what may stay on
 * and how the call goes on in its next frame.
 */
export class CallDevice {
  /** What shows. While a phone call holds the call, nothing is on. */
  on: boolean;

  private wanted: boolean;

  /** Chosen on, and Element Call has not said yet that it is. */
  private due = false;

  /** A hold is over and it is chosen on: it counts as on until Element Call has said what it is. */
  private returning = false;

  /** The space bar is held on a device that is off, and off again without it. */
  private talking = false;

  /** The last of Element Call's keys for it that it has not answered, and the choice it makes. */
  private press: { at: number; key: DeviceKey; makes: boolean } | undefined;

  /** What its request came to, until the user asks for it again. */
  refused: Refusal | undefined;

  /** What the user reads of that, until it works or they have read it. */
  told: Refusal | undefined;

  /** They have read it: the same is not told again before they ask again. */
  dismissed: boolean;

  /** `refused` and `dismissed`: how the frame before left it. */
  constructor(on: boolean, refused?: Refusal, dismissed = false) {
    this.on = on;
    this.wanted = on;
    this.refused = refused;
    this.dismissed = dismissed;
    this.told = dismissed ? undefined : refused;
  }

  /** As far as the user goes it is on, or may come on at any moment. */
  get expected(): boolean {
    return this.chosen || this.talking;
  }

  /** What Element Call is told to have it at, also when it is not there now. */
  get asked(): boolean {
    return this.wanted;
  }

  /** The user's choice, reported or not: on also while it is on its way, off once it is gone. */
  get chosen(): boolean {
    if (this.press && this.pressed) return this.press.makes;
    return this.wanted && (this.on || this.due);
  }

  /** On, or about to be again after a hold: what is told of it outside the page. */
  get counts(): boolean {
    return this.on || (this.returning && this.chosen);
  }

  /** Whether the call's next frame begins with it on: one that was refused is asked for again. */
  get choice(): boolean {
    return this.refused !== undefined || this.chosen;
  }

  /** Whether the frame may not even ask for it: it was refused, and the user did nothing since. */
  get withheld(): boolean {
    return this.refused !== undefined && !this.pressed;
  }

  private get pressed(): boolean {
    return this.press !== undefined && Date.now() - this.press.at < KEY_PATIENCE_MS;
  }

  /** The user turns it on or off here. */
  ask(on: boolean): void {
    this.wanted = on;
    this.due = on;
    this.returning = this.returning && on;
    this.talking = false;
    this.press = undefined;
    this.refused = undefined;
    this.dismissed = false;
  }

  /** The user pressed Element Call's key for it: the next change is theirs. */
  key(key: DeviceKey): void {
    const { chosen } = this;
    // Talking for as long as the bar is held chooses nothing.
    this.talking = key === 'down' && !chosen;
    const makes = key === 'switch' ? !chosen : key === 'down' && chosen;
    this.press = { at: Date.now(), key, makes };
    // Switched off, it is not on its way any more, also once the press is long ago.
    if (!makes) {
      this.due = false;
      this.wanted = this.wanted && this.on;
    }
    this.dismissed = false;
  }

  /**
   * Takes what the frame's request for it came to; true when it has to be
   * turned off, since Element Call shows one it was refused as on. After a key
   * the user wants it before Element Call has said so.
   */
  answer(answer: CaptureAnswer): boolean {
    if (answer === 'given') {
      this.refused = undefined;
      this.told = undefined;
      this.dismissed = false;
      return false;
    }
    if (!this.wanted && !this.pressed && !this.talking) return false;
    this.refused = answer;
    if (!this.dismissed) this.told = answer;
    this.wanted = false;
    this.on = false;
    this.due = false;
    this.returning = false;
    this.talking = false;
    this.press = undefined;
    return true;
  }

  dismiss(): void {
    if (this.told === undefined) return;
    this.told = undefined;
    this.dismissed = true;
  }

  /** Takes Element Call's report; true when it came on though the user has it off. */
  report(on: boolean): boolean {
    if (on === this.on) {
      if (on) this.due = false;
      return false;
    }
    const byKey = this.pressed ? this.press : undefined;
    this.press = undefined;
    if (on && !this.wanted && !byKey && !this.talking) return true;
    // What came of the keys counts, not what they add up to; but the bar turns nothing on.
    if (byKey) this.wanted = on && (byKey.key === 'switch' || byKey.makes);
    if (!on) this.talking = false;
    this.on = on;
    this.due = false;
    this.returning = false;
    return false;
  }

  /**
   * Nothing is on any more, by no choice of the user's: that is noted as it is. What was off is
   * so for good, also where it was not the user who turned it off: a device that is gone, or a
   * microphone that Element Call mutes as one joins a large call.
   */
  rest(): void {
    const { chosen } = this;
    this.wanted = chosen;
    this.on = false;
    this.due = chosen;
    this.talking = false;
    this.press = undefined;
  }

  /** The hold is over: it goes on as chosen, once Element Call has it so. */
  goOn(): void {
    this.returning = this.chosen;
  }

  /** Shows the choice itself, where no frame reports what became of it. */
  showChoice(): void {
    this.rest();
    this.on = this.due;
  }
}
