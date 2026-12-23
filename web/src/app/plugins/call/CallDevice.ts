/** How long after its key a device may still come on, or go off, because of it. */
const KEY_PATIENCE_MS = 10_000;

/**
 * The microphone or the camera of a running call. What Element Call reports is
 * what shows; what the user last asked for decides what may stay on.
 */
export class CallDevice {
  on: boolean;

  private wanted: boolean;

  /** It was on, and went off without the user: unplugged, or taken by another app. */
  private lost = false;

  private wasOn = false;

  /** When the user pressed Element Call's own key for it. */
  private keyAt: number | undefined;

  constructor(on: boolean) {
    this.on = on;
    this.wanted = on;
  }

  /** Whether the call's next frame begins with it on. */
  get choice(): boolean {
    return this.wanted && !this.lost;
  }

  /** The user turns it on or off here. */
  ask(on: boolean): void {
    this.wanted = on;
    this.lost = false;
    this.keyAt = undefined;
  }

  /** The user pressed Element Call's key for it: the next change is theirs. */
  key(): void {
    this.keyAt = Date.now();
  }

  /** Takes Element Call's report; true when it is on though the user has it off. */
  report(on: boolean): boolean {
    const byKey = this.keyAt !== undefined && Date.now() - this.keyAt < KEY_PATIENCE_MS;
    if (on && !this.wanted && !byKey) return true;
    if (on !== this.on) {
      if (byKey) this.ask(on);
      this.on = on;
      this.lost = !on && this.wanted && this.wasOn;
    }
    this.wasOn ||= on;
    return false;
  }
}
