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

  constructor(on: boolean) {
    this.on = on;
    this.wanted = on;
  }

  /** What the user has it at, whether or not Element Call has come to it yet. */
  get asked(): boolean {
    return this.wanted;
  }

  /** Whether the call's next frame begins with it on: one that is gone, or was never confirmed, is off. */
  get choice(): boolean {
    return this.wanted && this.on;
  }

  /** The user turns it on or off here. */
  ask(on: boolean): void {
    this.wanted = on;
    this.keyAt = undefined;
  }

  /** The user pressed Element Call's key for it: the next change is theirs. */
  key(): void {
    this.keyAt = Date.now();
  }

  /** Takes Element Call's report; true when it came on though the user has it off. */
  report(on: boolean): boolean {
    if (on === this.on) return false;
    const byKey = this.keyAt !== undefined && Date.now() - this.keyAt < KEY_PATIENCE_MS;
    this.keyAt = undefined;
    if (on && !this.wanted && !byKey) return true;
    if (byKey) this.wanted = on;
    this.on = on;
    return false;
  }
}
