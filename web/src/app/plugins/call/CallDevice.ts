import type { CaptureAnswer } from './frameDevices';

/** Why the call does not get a device. */
export type Refusal = Exclude<CaptureAnswer, 'given'>;

/** How long after its key a device may still come on, or go off, because of it. */
const KEY_PATIENCE_MS = 10_000;

/**
 * The microphone or the camera of a running call. What Element Call reports is
 * what shows; what the user last asked for decides what may stay on.
 */
export class CallDevice {
  on: boolean;

  private wanted: boolean;

  /** When the user pressed Element Call's own key for it. */
  private keyAt: number | undefined;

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

  /** What the user has it at, whether or not Element Call has come to it yet. */
  get asked(): boolean {
    return this.wanted;
  }

  /**
   * Whether the call's next frame begins with it on: one that is gone, or was
   * never confirmed, is off; one that was refused is asked for again.
   */
  get choice(): boolean {
    return this.refused !== undefined || (this.wanted && this.on);
  }

  /** Whether the frame may not even ask for it: it was refused, and the user did nothing since. */
  get withheld(): boolean {
    return this.refused !== undefined && !this.pressed;
  }

  private get pressed(): boolean {
    return this.keyAt !== undefined && Date.now() - this.keyAt < KEY_PATIENCE_MS;
  }

  /** The user turns it on or off here. */
  ask(on: boolean): void {
    this.wanted = on;
    this.keyAt = undefined;
    this.refused = undefined;
    this.dismissed = false;
  }

  /** The user pressed Element Call's key for it: the next change is theirs. */
  key(): void {
    this.keyAt = Date.now();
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
    if (!this.wanted && !this.pressed) return false;
    this.refused = answer;
    if (!this.dismissed) this.told = answer;
    this.wanted = false;
    this.on = false;
    this.keyAt = undefined;
    return true;
  }

  dismiss(): void {
    if (this.told === undefined) return;
    this.told = undefined;
    this.dismissed = true;
  }

  /** Takes Element Call's report; true when it came on though the user has it off. */
  report(on: boolean): boolean {
    if (on === this.on) return false;
    const byKey = this.pressed;
    this.keyAt = undefined;
    if (on && !this.wanted && !byKey) return true;
    if (byKey) this.wanted = on;
    this.on = on;
    return false;
  }
}
