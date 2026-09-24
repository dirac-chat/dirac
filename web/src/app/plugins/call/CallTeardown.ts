// How long after a hangup to wait for Element Call's `io.element.close` before tearing the
// embed down anyway.
export const HANGUP_TEARDOWN_FALLBACK_MS = 10_000;

// How long after EC hangs up, or gives up being kept on screen, it may take to ask to be
// closed. On a normal leave EC first plays its leave sound (at most 1.13 s in EC 0.26), then
// awaits `set_always_on_screen(false)` and sends `io.element.close` right after. On an error
// it never asks: it stays open showing the error until the user closes it.
export const CLOSE_GRACE_MS = 4_000;

// How long EC may take to connect (send its MatrixRTC membership) after the embed starts
// before it is assumed to be stuck. EC reports `io.element.join` straight away, before it has
// even authenticated with the SFU, so that is no sign of progress.
export const CONNECT_TIMEOUT_MS = 30_000;

/** `failed`: EC left or gave up without asking to be closed. `timeout`: EC never connected. */
export type CallErrorReason = 'failed' | 'timeout';

type Timer = ReturnType<typeof setTimeout> | undefined;

/**
 * Decides when the call embed may be disposed, and when EC has failed. Element Call
 * announces a hangup before it has left the MatrixRTC session and asks to be closed
 * (`io.element.close`) once it is safe to dispose of it, so a hangup only arms a fallback
 * timer and a close tears down at once (as Element Web's `ElementCall` onHangup / onClose).
 * When EC fails it shows its own error page and waits for the user instead of asking to be
 * closed, so the embed must then stay alive until EC's Close, or the user dismisses it.
 */
export class CallTeardown {
  private fallbackTimer: Timer;

  private graceTimer: Timer;

  private joinTimer: Timer;

  private errorReason: CallErrorReason | undefined;

  private connected = false;

  private leaving = false;

  private done = false;

  private readonly teardown: () => void;

  private readonly onErrorChange: () => void;

  public constructor(teardown: () => void, onErrorChange: () => void = () => undefined) {
    this.teardown = teardown;
    this.onErrorChange = onErrorChange;
  }

  public get error(): CallErrorReason | undefined {
    return this.errorReason;
  }

  /** The embed has started: EC should connect before long. */
  public start(): void {
    if (this.done || this.connected || this.joinTimer !== undefined) return;
    this.joinTimer = setTimeout(() => this.setError('timeout'), CONNECT_TIMEOUT_MS);
  }

  /** EC sent its MatrixRTC membership: it got past authenticating with the SFU. */
  public onConnected(): void {
    this.connected = true;
    if (this.joinTimer !== undefined) clearTimeout(this.joinTimer);
    this.joinTimer = undefined;
  }

  /** We asked the widget to hang up: expect it to leave and close, or give up after a while. */
  public onHangupRequested(): void {
    this.leaving = true;
    if (this.done || this.errorReason || this.fallbackTimer !== undefined) return;
    this.fallbackTimer = setTimeout(() => this.fire(), HANGUP_TEARDOWN_FALLBACK_MS);
  }

  /** The widget left the call: it should ask to be closed soon, unless it failed. */
  public onHangup(): void {
    if (this.done || this.errorReason) return;
    this.onHangupRequested();
    this.expectClose();
  }

  /** The widget no longer needs to stay on screen: it is leaving, or showing an error. */
  public onAlwaysOnScreenOff(): void {
    if (this.done || this.errorReason) return;
    // EC only gives this up when leaving or on an error (CallView onLeft / error boundary
    // onError); before it connected, and without a hangup, there is nothing to leave.
    if (!this.connected && !this.leaving) {
      this.setError('failed');
      return;
    }
    this.expectClose();
  }

  /**
   * The widget (re)joined the call (e.g. EC's Reconnect): no pending hangup may dispose it
   * or flag it as failed. The connect timeout keeps running until it actually connects.
   */
  public onJoin(): void {
    this.leaving = false;
    [this.fallbackTimer, this.graceTimer].forEach((timer) => {
      if (timer !== undefined) clearTimeout(timer);
    });
    this.fallbackTimer = undefined;
    this.graceTimer = undefined;
    this.setError(undefined);
  }

  /** The widget is done and may be disposed of now. */
  public onClose(): void {
    this.fire();
  }

  /** The embed is going away for another reason; never tear down after this. */
  public dispose(): void {
    this.done = true;
    this.clearTimers();
  }

  private expectClose(): void {
    if (this.graceTimer !== undefined) clearTimeout(this.graceTimer);
    this.graceTimer = setTimeout(() => this.setError('failed'), CLOSE_GRACE_MS);
  }

  private setError(reason: CallErrorReason | undefined): void {
    if (this.done) return;
    // Keep the failed embed alive for its error page.
    if (reason) this.clearTimers();
    if (this.errorReason === reason) return;
    this.errorReason = reason;
    this.onErrorChange();
  }

  private clearTimers(): void {
    [this.fallbackTimer, this.graceTimer, this.joinTimer].forEach((timer) => {
      if (timer !== undefined) clearTimeout(timer);
    });
    this.fallbackTimer = undefined;
    this.graceTimer = undefined;
    this.joinTimer = undefined;
  }

  private fire(): void {
    if (this.done) return;
    this.dispose();
    this.teardown();
  }
}
