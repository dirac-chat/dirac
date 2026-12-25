// Some homeservers' LiveKit JWT service intermittently rejects valid OpenID tokens. Element
// Call only fetches the JWT once per instance, so a failed start is retried with a fresh
// embed: the initial attempt plus two retries, after these delays.
export const CALL_MAX_ATTEMPTS = 3;
export const CALL_RETRY_DELAYS_MS = [1_000, 3_000];

/**
 * - `connecting`: the first attempt is in progress;
 * - `retrying`: an earlier attempt failed; the next one is pending or in progress;
 * - `connected`: EC joined the MatrixRTC session; later failures are EC's to handle;
 * - `failed`: every attempt failed before connecting.
 */
export type CallAttemptPhase = 'connecting' | 'retrying' | 'connected' | 'failed';

export type CallAttempt = {
  roomId: string;
  attempt: number;
  maxAttempts: number;
  phase: CallAttemptPhase;
  lastErrorTitle?: string;
};

export const getCallAttemptMessage = (attempt: CallAttempt | undefined): string | undefined => {
  if (attempt?.phase === 'retrying') {
    return `Couldn't connect — retrying (attempt ${attempt.attempt} of ${attempt.maxAttempts})…`;
  }
  if (attempt?.phase === 'failed') {
    const title = attempt.lastErrorTitle ? `: ${attempt.lastErrorTitle}` : '';
    return `Call failed after ${attempt.maxAttempts} attempts${title}`;
  }
  return undefined;
};

type CallStartParams = { room: { roomId: string } };

/**
 * Tracks one call the user asked for across the embeds started for it. Only failures before
 * the call connected are retried; the state is reported through `onChange`.
 */
export class CallRetry<P extends CallStartParams> {
  private params: P | undefined;

  /** What the user changed since the last attempt failed, asked as the next one starts. */
  private update: ((params: P) => P) | undefined;

  private current: CallAttempt | undefined;

  // Whether the embed for `current.attempt` is running (as opposed to waiting to retry).
  private inProgress = false;

  private timer: ReturnType<typeof setTimeout> | undefined;

  private readonly launch: (params: P) => void;

  private readonly onChange: (attempt: CallAttempt | undefined) => void;

  /**
   * @param launch Starts a fresh embed for the call (replacing any current one); may throw.
   * @param onChange Called with the new state whenever it changes.
   */
  public constructor(
    launch: (params: P) => void,
    onChange: (attempt: CallAttempt | undefined) => void
  ) {
    this.launch = launch;
    this.onChange = onChange;
  }

  public get attempt(): CallAttempt | undefined {
    return this.current;
  }

  /** The user starts a call: a fresh set of attempts, canceling any pending retry. */
  public start(params: P): void {
    this.clearTimer();
    this.inProgress = false;
    this.launch(params);
    this.params = params;
    this.update = undefined;
    this.inProgress = true;
    this.set({
      roomId: params.room.roomId,
      attempt: 1,
      maxAttempts: CALL_MAX_ATTEMPTS,
      phase: 'connecting',
    });
  }

  /**
   * The user asks to try the last call again after it failed, or to reconnect it: in a new
   * embed, with the parameters `update` gives (the user's media choices by then).
   */
  public retry(update: (params: P) => P = (params) => params): void {
    const params = this.paramsNow();
    if (params) this.start(update(params));
  }

  public connected(roomId: string): void {
    if (!this.current || this.current.roomId !== roomId || !this.inProgress) return;
    this.inProgress = false;
    this.set({ ...this.current, phase: 'connected' });
  }

  /**
   * The running attempt failed; `connected` tells whether it had connected first. The next
   * attempts, the user's own retry included, start with the parameters `update` gives by then:
   * the call can be muted, or held, while no attempt runs.
   */
  public failed(
    roomId: string,
    connected: boolean,
    errorTitle?: string,
    update: (params: P) => P = (params) => params
  ): void {
    const { current } = this;
    if (!current || current.roomId !== roomId || !this.inProgress || connected) return;
    this.inProgress = false;
    this.update = update;

    if (current.attempt >= current.maxAttempts) {
      this.set({ ...current, phase: 'failed', lastErrorTitle: errorTitle });
      return;
    }

    const delay = CALL_RETRY_DELAYS_MS[current.attempt - 1];
    // eslint-disable-next-line no-console
    console.warn(
      `Call attempt ${current.attempt} of ${current.maxAttempts} failed before connecting` +
        ` (${errorTitle ?? 'unknown error'}); retrying in ${delay} ms`
    );
    this.set({ ...current, phase: 'retrying', lastErrorTitle: errorTitle });
    this.timer = setTimeout(() => this.next(), delay);
  }

  /** The call ended or was abandoned: stop retrying and forget it. */
  public cancel(): void {
    this.clearTimer();
    this.inProgress = false;
    this.params = undefined;
    this.update = undefined;
    this.set(undefined);
  }

  private next(): void {
    this.timer = undefined;
    const { current } = this;
    const params = this.paramsNow();
    if (!params || !current) return;
    this.set({ ...current, attempt: current.attempt + 1 });
    try {
      this.launch(params);
      this.inProgress = true;
    } catch (e) {
      this.set({
        ...current,
        attempt: current.attempt + 1,
        phase: 'failed',
        lastErrorTitle: e instanceof Error ? e.message : current.lastErrorTitle,
      });
    }
  }

  private paramsNow(): P | undefined {
    if (this.params && this.update) this.params = this.update(this.params);
    this.update = undefined;
    return this.params;
  }

  private set(attempt: CallAttempt | undefined): void {
    this.current = attempt;
    this.onChange(attempt);
  }

  private clearTimer(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }
}
