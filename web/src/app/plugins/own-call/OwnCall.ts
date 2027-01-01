import type { BackendError } from '../../../backend/client';
import type { CallStartParams } from '../../hooks/useCallEmbed';
import type { CallPreferences } from '../../state/callPreferences';
import { settings } from '../../state/preferences';
import { requestAndroidCapture } from '../../utils/captureGrant';
import { shellEngine } from '../../utils/shellOwnCall';
import type { RefusedDevices } from '../call/CallControl';
import type { CallOptions } from '../call/CallEmbed';
import { CONNECT_TIMEOUT_MS, HANGUP_DEADLINE_MS, type CallErrorReason } from '../call/CallTeardown';
import type { CapturedDevice } from '../call/frameDevices';
import type { RunningCall } from '../call/running';
import { startsVideo } from '../call/startParams';
import { blursNow } from './blursNow';
import { type Asked, type Engine, type EngineState, type Person } from './engine';
import { givesUpAfter } from './givesUp';
import { OwnControl } from './OwnControl';

/** How long a reaction shows. */
const REACTION_MS = 4_000;

/** How long a call may take to get a way for sound and pictures before the user is told. */
const ARRIVES_MS = 5_000;

/** What the screen of the call shows. */
export type Stage = {
  people: readonly Person[];
  /** By the person: what they react with now. */
  reactions: Readonly<Record<string, string>>;
  /** The way to the media server is not there now, or not for what the user has on. */
  reconnecting: boolean;
  /** A while has gone by, and sound and pictures have not had a way yet. */
  connecting: boolean;
  /** The other person of the direct chat was called, and nobody has come yet. */
  awaited: boolean;
  /** They are rung now. */
  ringing: boolean;
  /** Who came first after that, by their `id`. */
  answeredBy?: string;
};

/**
 * Ends of a call that is not there yet which another try would not change. The
 * account being in a call is none: the one just left can still be ending.
 */
const FINAL = ['bad_request', 'not_found', 'unsupported'];

const EMPTY: Stage = {
  people: [],
  reactions: {},
  reconnecting: false,
  connecting: false,
  awaited: false,
  ringing: false,
};

/** One try of one of Dirac's own calls, from the press that starts it until it is gone. */
export class OwnCall implements RunningCall {
  readonly roomId: string;

  readonly account: string;

  readonly control: OwnControl;

  /** This device is in the call and its media has a way. */
  connected = false;

  leaving = false;

  devicesKnown = false;

  error: CallErrorReason | undefined;

  readonly errorTitle = undefined;

  stage: Stage = EMPTY;

  private readonly id = crypto.randomUUID();

  private readonly events: CallOptions['events'];

  private readonly engine: Engine;

  private readonly gone = new AbortController();

  private readonly listeners = new Set<() => void>();

  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  /** The native part has the call. */
  private started = false;

  /** This call is for the other person of a direct chat, and nobody has come yet. */
  private calls: boolean;

  constructor(options: CallOptions, engine: Engine = shellEngine) {
    const { account, params, media, events } = options;
    this.roomId = params.room.roomId;
    this.account = account;
    this.calls = params.dm && !params.ongoing && !params.answering;
    this.events = events;
    this.engine = engine;
    this.control = new OwnControl(
      media,
      { refused: params.refused, dismissed: params.dismissed, held: options.held },
      (asked) => this.ask(asked),
      (device) =>
        requestAndroidCapture(device === 'microphone', device === 'camera', this.gone.signal)
    );
    this.load(params, media).catch((error) => {
      if (this.gone.signal.aborted) return;
      events.onNotStarted({ message: error instanceof Error ? error.message : String(error) });
    });
  }

  get joined(): boolean {
    return this.connected;
  }

  mediaChoices(): CallPreferences {
    return this.control.mediaChoices();
  }

  refusals(): RefusedDevices {
    return this.control.refusals();
  }

  dismissedDevices(): CapturedDevice[] {
    return this.control.dismissedDevices();
  }

  onStateChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Its screen is the page's own. */
  // eslint-disable-next-line class-methods-use-this
  setTheme(): void {}

  /** Asks the native part for something of this call. */
  ask(asked: Asked): void {
    if (!this.started) return;
    this.engine.ask(this.id, asked).catch((error) => {
      // eslint-disable-next-line no-console
      console.error('the call did not hear what was asked of it:', error);
    });
  }

  /** The user ends the call; one that is not there yet has nobody to say goodbye to. */
  async hangup(): Promise<void> {
    if (this.leaving) return;
    if (!this.connected || this.error) {
      this.close();
      return;
    }
    this.leaving = true;
    this.after('leave', HANGUP_DEADLINE_MS, () => this.close());
    this.ask({ what: 'hangUp' });
    this.changed();
  }

  close(): void {
    if (this.gone.signal.aborted) return;
    this.events.onClosed();
  }

  dispose(): void {
    if (this.gone.signal.aborted) return;
    // The backend leaves for a call that is let go of.
    this.ask({ what: 'close' });
    this.gone.abort();
    this.timers.forEach((timer) => clearTimeout(timer));
  }

  private async load(params: CallStartParams, media: CallPreferences) {
    const { control, engine, gone } = this;
    const wanted = control.begins;
    const allowed = await requestAndroidCapture(wanted.microphone, wanted.camera, gone.signal);
    if (gone.signal.aborted) return;
    // The call starts with what it may have; the rest shows as off, and why.
    control.refuse([
      ...(wanted.microphone && !allowed.audio ? (['microphone'] as const) : []),
      ...(wanted.camera && !allowed.video ? (['camera'] as const) : []),
    ]);
    this.devicesKnown = true;
    this.changed();

    const stop = await engine.listen(this.id, {
      state: (state) => this.heard(state),
      reaction: (from, emoji) => this.react(from, emoji),
      ended: (end) => this.ended(end),
    });
    if (gone.signal.aborted) {
      stop();
      return;
    }
    gone.signal.addEventListener('abort', stop);
    givesUpAfter(
      CONNECT_TIMEOUT_MS,
      () => this.fail('timeout'),
      (ms, act) => this.after('connect', ms, act)
    );
    const { held, begins } = control;
    this.started = true;
    control.started();
    const follow = () => this.ask({ what: 'blur', on: blursNow() });
    gone.signal.addEventListener('abort', settings.subscribe('callBlur', follow));
    const ring = params.dm ? 'ring' : 'notification';
    this.arrives();
    await engine.start({
      call: this.id,
      account: this.account,
      roomId: this.roomId,
      begin: {
        video: startsVideo({ ...params, pref: media }),
        ring: params.ongoing || params.answering ? undefined : ring,
        answering: params.answering,
        launch: params.launch,
      },
      ...begins,
      held,
      blur: blursNow(),
    });
  }

  private heard(state: EngineState) {
    if (this.gone.signal.aborted) return;
    if (this.error) {
      this.control.heardLate(state);
      return;
    }
    this.control.heard(state);
    const { people, reconnecting, keptBack = false, arrived = true } = state;
    const other = people.find(({ own }) => !own);
    if (this.calls && other) this.stage = { ...this.stage, answeredBy: other.id };
    this.calls &&= !other;
    const awaited = this.calls && state.joined;
    // Away for longer, this device is taken out of the call, and nobody is rung any more.
    const ringing = awaited && state.ringing && !reconnecting;
    this.stage = {
      ...this.stage,
      people,
      // What was never there does not come back.
      reconnecting: arrived && (reconnecting || keptBack),
      awaited,
      ringing,
    };
    if (state.joined && !reconnecting && !this.connected) {
      this.connected = true;
      this.stopTimer('connect');
      this.events.onConnected();
      // Now everybody is there to be seen, and it has its time again.
      if (!this.stage.connecting) this.arrives();
    }
    if (this.connected && arrived) {
      this.stopTimer('arrive');
      this.stage = { ...this.stage, connecting: false };
    }
    this.changed();
  }

  /** Says so when it takes long. */
  private arrives() {
    this.after('arrive', ARRIVES_MS, () => {
      this.stage = { ...this.stage, connecting: true };
      this.changed();
    });
  }

  private react(from: string, emoji: string) {
    const { reactions } = this.stage;
    this.stage = { ...this.stage, reactions: { ...reactions, [from]: emoji } };
    this.after(`reaction ${from}`, REACTION_MS, () => {
      const rest = Object.entries(this.stage.reactions).filter(([person]) => person !== from);
      this.stage = { ...this.stage, reactions: Object.fromEntries(rest) };
      this.changed();
    });
    this.changed();
  }

  private ended({ code, message }: { code: string; message: string }) {
    if (this.gone.signal.aborted || this.error) return;
    this.started = false;
    if (code === '' || this.leaving) this.close();
    else if (this.connected) this.events.onCutOff({ code, message } as BackendError);
    else if (FINAL.includes(code)) this.events.onNotStarted({ code, message } as BackendError);
    else this.fail('failed');
  }

  /** Nothing came of this try. It stays, with its buttons, for the next one or the user. */
  private fail(reason: CallErrorReason) {
    this.ask({ what: 'close' });
    this.started = false;
    this.control.stopped();
    this.stopTimer('connect');
    this.stopTimer('arrive');
    this.error = reason;
    this.events.onError();
    this.changed();
  }

  private after(what: string, ms: number, act: () => void) {
    this.stopTimer(what);
    this.timers.set(what, setTimeout(act, ms));
  }

  private stopTimer(what: string) {
    clearTimeout(this.timers.get(what));
    this.timers.delete(what);
  }

  private changed() {
    this.listeners.forEach((listener) => listener());
  }
}
