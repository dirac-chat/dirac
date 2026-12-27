import type { AskedOfCall, ShellCall } from '../../utils/shellCall';
import type { CallAttemptPhase } from './CallRetry';
import type { CallErrorReason } from './CallTeardown';
import type { RunningControl } from './running';

/** The call without its name for the shell, which `OngoingCall` gives. */
export type CallNow = Omit<ShellCall, 'id' | 'since'> & { connected: boolean };

type Shell = {
  set: (call: ShellCall, answers?: number) => Promise<unknown>;
  end: (id: string) => Promise<unknown>;
};

/**
 * Whether a call whose frame failed goes on: while another attempt is to come. `connecting`
 * is a failure the retries have not heard of yet, which they answer at once.
 */
export const goesOn = (
  error: CallErrorReason | undefined,
  phase: CallAttemptPhase | undefined
): boolean => !error || phase === 'connecting' || phase === 'retrying';

/**
 * Tells the app's shell of the page's call: one ID for as long as the call goes on, whatever
 * frames it takes, and nothing twice. What it tells arrives in order.
 */
export class OngoingCall {
  private told: ShellCall | undefined;

  private line: Promise<unknown> = Promise.resolve();

  private readonly shell: Shell;

  private readonly newId: () => string;

  private readonly now: () => number;

  constructor(
    shell: Shell,
    newId: () => string = () => crypto.randomUUID(),
    now: () => number = () => Date.now()
  ) {
    this.shell = shell;
    this.newId = newId;
    this.now = now;
  }

  public get id(): string | undefined {
    return this.told?.id;
  }

  public get roomId(): string | undefined {
    return this.told?.roomId;
  }

  /** Tells the shell nothing before `ready`: it would answer to nobody. */
  public waitFor(ready: Promise<unknown>): void {
    this.send(() => ready);
  }

  /** The call as it is now, or none any more; `answers` a request of the shell's. */
  public tell(call: CallNow | undefined, answers?: number): void {
    const { told } = this;
    if (!call) {
      if (!told) return;
      this.told = undefined;
      this.send(() => this.shell.end(told.id));
      return;
    }
    const { connected, ...rest } = call;
    // Another room is another call.
    const same =
      told && told.account === call.account && told.roomId === call.roomId ? told : undefined;
    const next: ShellCall = {
      ...rest,
      id: same?.id ?? this.newId(),
      since: same?.since ?? (connected ? this.now() : undefined),
    };
    if (answers === undefined && same && JSON.stringify(same) === JSON.stringify(next)) return;
    this.told = next;
    this.send(() => this.shell.set(next, answers));
  }

  private send(what: () => Promise<unknown>): void {
    this.line = this.line.then(what).catch((error) => {
      // eslint-disable-next-line no-console
      console.error('the app did not hear of the call:', error);
    });
  }
}

/** How long Element Call may take to say that the microphone went on or off. */
const SWITCH_PATIENCE_MS = 3_000;

/**
 * Does what the shell asks of the call's devices. Resolves once there is something to answer:
 * a microphone that is switched is waited for, for a while, where a frame says what becomes of it.
 */
export const doAsked = async (
  what: Exclude<AskedOfCall['what'], 'end'>,
  control: RunningControl
): Promise<void> => {
  if (what === 'hold') control.hold();
  if (what === 'resume') control.resume();
  if (what !== 'mute' && what !== 'unmute') return;
  const { microphone, refused } = control.getSnapshot();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stop = () => {};
  const changed = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, SWITCH_PATIENCE_MS);
    stop = control.subscribe(() => {
      const now = control.getSnapshot();
      if (now.held || now.microphone !== microphone || now.refused !== refused) resolve();
    });
  });
  if (control.setMicrophone(what === 'unmute') && !control.held) await changed;
  clearTimeout(timer);
  stop();
};
