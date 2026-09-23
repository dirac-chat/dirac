// How long after a hangup to wait for Element Call's `io.element.close` before tearing the
// embed down anyway.
export const HANGUP_TEARDOWN_FALLBACK_MS = 10_000;

/**
 * Decides when the call embed may be disposed. Element Call announces a hangup before it
 * has left the MatrixRTC session and asks to be closed (`io.element.close`) once it is safe
 * to dispose of it, so a hangup only arms a fallback timer and a close tears down at once.
 * Mirrors Element Web's `ElementCall` onHangup / onClose handling.
 */
export class CallTeardown {
  private timer: ReturnType<typeof setTimeout> | undefined;

  private done = false;

  private readonly teardown: () => void;

  private readonly fallbackMs: number;

  public constructor(teardown: () => void, fallbackMs = HANGUP_TEARDOWN_FALLBACK_MS) {
    this.teardown = teardown;
    this.fallbackMs = fallbackMs;
  }

  /** The widget left the call, or we asked it to: expect a close, or give up after a while. */
  public onHangup(): void {
    if (this.done || this.timer !== undefined) return;
    this.timer = setTimeout(() => this.fire(), this.fallbackMs);
  }

  /** The widget (re)joined the call: a pending hangup fallback must not dispose it. */
  public onJoin(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** The widget is done and may be disposed of now. */
  public onClose(): void {
    this.fire();
  }

  /** The embed is going away for another reason; never tear down after this. */
  public dispose(): void {
    this.done = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private fire(): void {
    if (this.done) return;
    this.dispose();
    this.teardown();
  }
}
