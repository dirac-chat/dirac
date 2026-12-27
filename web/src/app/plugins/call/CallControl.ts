import type { CallPreferences } from '../../state/callPreferences';
import { CallDevice, type DeviceKey, type Refusal } from './CallDevice';
import type { CapturedDevice, CaptureAnswer, FrameDevices } from './frameDevices';
import type { RunningControl } from './running';
import type { ElementMediaStateDetail, ElementMediaStatePayload } from './types';

type DeviceName = 'microphone' | 'video';
type CallLayout = 'spotlight' | 'grid';

/** The parts of Element Call's page that the app reads and presses. */
const SHARE = '[data-testid="incall_screenshare"]';
export const LEAVE = '[data-testid="incall_leave"]';
const SETTINGS = ['settings-bottom-left', 'settings-bottom-center'];
const layoutInput = (layout: CallLayout) => `input[type="radio"][value="${layout}"]`;

const FIELD = { microphone: 'audio_enabled', video: 'video_enabled' } as const;
/** What the browser calls each when it is asked for. */
const CAPTURED = { microphone: 'audio', video: 'video' } as const;
const DEVICES = ['microphone', 'video'] as const;

/** How long Element Call may take to turn the devices off for a hold. */
const SILENCE_PATIENCE_MS = 500;

/** Where Element Call leaves its keys alone: in a dialog, and where text is typed. */
const TYPING = [
  'dialog',
  '[role="dialog"]',
  'textarea',
  '[contenteditable]:not([contenteditable="false"])',
  ...['text', 'search', 'email', 'url', 'password', 'number', 'tel'].map(
    (type) => `input[type="${type}"]`
  ),
  'input:not([type])',
].join();

/** What a key of Element Call's does, if it is one that switches a device. */
const keyOf = ({ type, key }: KeyboardEvent): [DeviceName, DeviceKey] | undefined => {
  if (key === ' ') return ['microphone', type === 'keydown' ? 'down' : 'up'];
  if (type !== 'keydown') return undefined;
  if (key === 'm') return ['microphone', 'switch'];
  return key === 'v' ? ['video', 'switch'] : undefined;
};

/** Devices the call does not get, and why. */
export type RefusedDevices = Partial<Record<CapturedDevice, Refusal>>;

/** How the call was in the frame before: what was refused, what of it was read, whether it was held. */
type Before = {
  refused?: RefusedDevices;
  dismissed?: readonly CapturedDevice[];
  held?: boolean;
  /** What the frame was given, once it has loaded. */
  frameDevices?: () => FrameDevices | undefined;
};

/** What the buttons of a call show. */
export type CallControlSnapshot = {
  microphone: boolean;
  video: boolean;
  sound: boolean;
  /** Whether the screen is shared; undefined where there is no Share. */
  sharing?: boolean;
  /** Whether one person has the most room, rather than all the same. */
  spotlight: boolean;
  /** The devices the user is told of, which the call does not get. */
  refused: RefusedDevices;
  /** A phone call holds the call: nothing is on, whatever the user chose. */
  held: boolean;
  /** And nothing of the user is sent any more, which they are told then. */
  silent: boolean;
  /** Whether the user is heard, or seen, but for a hold: then as they chose, until all is back. */
  heard: boolean;
  seen: boolean;
};

/**
 * The devices, the sound and the menus of the call in one frame. The devices
 * are Element Call's: it is asked with `io.element.device_mute` and reports
 * back with the same. For the rest its page is worked directly.
 *
 * A phone call can hold the call: until it is over nothing of the user is sent
 * and nothing is heard, and then all is as they chose, also when they chose it
 * meanwhile, or in another frame.
 */
export class CallControl implements RunningControl {
  private readonly devices: Record<DeviceName, CallDevice>;

  private hears: boolean;

  private readonly call: {
    send: (action: string, data: Record<string, unknown>) => Promise<unknown>;
  };

  private readonly iframe: HTMLIFrameElement;

  private shareOffered = false;

  private leaving = false;

  /** The frame failed. What it still reports says nothing of the user's choice. */
  private failed = false;

  private onHold: boolean;

  /** In a hold: nothing is sent any more. */
  private silent: boolean;

  /** Element Call's word that all is off is waited for, but not for long. */
  private waitsForReport = false;

  private silenceTimer: ReturnType<typeof setTimeout> | undefined;

  private readonly frameDevices: () => FrameDevices | undefined;

  /** Stopped here, and not reported on since. */
  private readonly stopped = new Set<CapturedDevice>();

  /** What Element Call last said is on, wanted or not. */
  private readonly runs: Record<DeviceName, boolean> = { microphone: false, video: false };

  /** Element Call has reported its devices once. */
  private reported = false;

  private snapshot: CallControlSnapshot;

  private readonly listeners = new Set<() => void>();

  private stopObserving: (() => void) | undefined;

  constructor(
    begins: CallPreferences,
    call: { send: (action: string, data: Record<string, unknown>) => Promise<unknown> },
    iframe: HTMLIFrameElement,
    { refused = {}, dismissed = [], held = false, frameDevices = () => undefined }: Before = {}
  ) {
    this.devices = {
      microphone: new CallDevice(begins.microphone, refused.audio, dismissed.includes('audio')),
      video: new CallDevice(begins.video, refused.video, dismissed.includes('video')),
    };
    this.hears = begins.sound;
    this.onHold = held;
    // A frame that begins held gets no device.
    this.silent = held;
    this.frameDevices = frameDevices;
    if (held) DEVICES.forEach((name) => this.devices[name].rest());
    this.call = call;
    this.iframe = iframe;
    this.snapshot = {
      ...this.shown(),
      sharing: undefined,
      spotlight: false,
      refused: this.refusedAs('told'),
    };
  }

  get microphone(): boolean {
    return this.devices.microphone.on;
  }

  get video(): boolean {
    return this.devices.video.on;
  }

  /** Whether the others are heard. */
  get sound(): boolean {
    return this.hears && !this.onHold;
  }

  /** Whether a phone call holds the call. */
  get held(): boolean {
    return this.onHold;
  }

  readonly getSnapshot = (): CallControlSnapshot => this.snapshot;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** How the same call begins in a new frame. */
  mediaChoices(): CallPreferences {
    const { microphone, video } = this.devices;
    return { microphone: microphone.choice, video: video.choice, sound: this.hears };
  }

  /** What was refused and the user has not asked for again, for a try that follows by itself. */
  refusals(): RefusedDevices {
    return this.refusedAs('refused');
  }

  /** The devices whose refusal the user has read, for a new frame. */
  dismissedDevices(): CapturedDevice[] {
    return DEVICES.filter((name) => this.devices[name].dismissed).map((name) => CAPTURED[name]);
  }

  /** A phone call holds the call: all goes off, in Element Call too. The choices stay. */
  hold(): void {
    if (this.onHold) return;
    this.onHold = true;
    // Of one that may come on yet Element Call says that it is off, and that means nothing.
    const coming = DEVICES.some((name) => this.devices[name].expected && !this.runs[name]);
    DEVICES.forEach((name) => this.devices[name].rest());
    // Also a frame that only took too long to connect: it may yet be in the call.
    this.tell({ audio_enabled: false, video_enabled: false });
    if (this.failed) this.silence();
    else if (coming || this.sends()) {
      this.waitsForReport = !coming;
      this.silenceTimer = setTimeout(() => {
        this.silence();
        this.changed();
      }, SILENCE_PATIENCE_MS);
    } else this.silent = true;
    this.applySound();
    this.changed();
  }

  /** The phone call is over: all goes on as the user chose. */
  resume(): void {
    if (!this.onHold) return;
    this.onHold = false;
    this.silent = false;
    clearTimeout(this.silenceTimer);
    if (this.failed || this.leaving) {
      // The next frame begins with it, if one comes: nothing more is asked of this one.
      DEVICES.forEach((name) => this.devices[name].showChoice());
    } else {
      // Nothing of one that is off: Element Call would be asked for what it was refused.
      const on: ElementMediaStatePayload = {};
      DEVICES.forEach((name) => {
        this.devices[name].goOn();
        if (this.devices[name].asked) on[FIELD[name]] = true;
      });
      if (Object.keys(on).length > 0) this.tell(on);
    }
    this.applySound();
    this.changed();
  }

  /** The user has read why the devices are off. */
  dismissRefusedDevices(): void {
    DEVICES.forEach((name) => this.devices[name].dismiss());
    this.changed();
  }

  /** Whether the frame may not have a device before the user asks for it again. */
  withholds(device: CapturedDevice): boolean {
    return this.devices[device === 'audio' ? 'microphone' : 'video'].withheld;
  }

  /** What the frame's request for devices came to: a refused one goes off, there and here. */
  onCaptureAnswer(answers: Partial<Record<CapturedDevice, CaptureAnswer>>): void {
    const off: ElementMediaStatePayload = {};
    DEVICES.forEach((name) => {
      const answer = answers[CAPTURED[name]];
      if (answer && this.devices[name].answer(answer)) off[FIELD[name]] = false;
    });
    if (Object.keys(off).length > 0) this.tell(off);
    this.changed();
  }

  /** Follows Element Call's page, once it is there. */
  startObserving(): void {
    this.dispose();
    const page = this.iframe.contentDocument;
    if (!page) return;
    const onKey = (event: Event) => {
      const { altKey, ctrlKey, metaKey, shiftKey } = event as KeyboardEvent;
      // With one of these it is a shortcut of something else, which Element Call leaves alone.
      if (altKey || ctrlKey || metaKey || shiftKey) return;
      const [name, key] = keyOf(event as KeyboardEvent) ?? [];
      const focused = page.activeElement;
      if (!name || !key || focused?.closest(TYPING)) return;
      // The bar presses the button that is focused.
      if (key !== 'switch' && focused?.matches('button')) return;
      if (this.onHold) {
        // Element Call listens below the document. It may hear that the bar is let go of.
        if (key !== 'up') event.stopPropagation();
      } else if (!this.failed) this.devices[name].key(key);
    };
    page.addEventListener('keydown', onKey, true);
    page.addEventListener('keyup', onKey, true);
    const look = () => {
      // Someone who comes brings a sound of their own, which is not heard either.
      if (!this.sound) this.applySound();
      this.changed();
    };
    // A radio button that is chosen changes nothing that an observer sees.
    page.addEventListener('change', look, true);
    const observer = new MutationObserver(look);
    observer.observe(page, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-kind'],
    });
    this.stopObserving = () => {
      observer.disconnect();
      page.removeEventListener('keydown', onKey, true);
      page.removeEventListener('keyup', onKey, true);
      page.removeEventListener('change', look, true);
    };
    look();
  }

  dispose(): void {
    this.stopObserving?.();
    this.stopObserving = undefined;
  }

  /** Element Call says what the devices do now. */
  onMediaState(event: CustomEvent<ElementMediaStateDetail>): void {
    const data: ElementMediaStatePayload = event.detail.data ?? {};
    DEVICES.forEach((name) => {
      this.runs[name] = data[FIELD[name]] ?? this.runs[name];
    });
    if (this.onHold) {
      // One that comes on by itself is not waited for either.
      if (this.silent && this.sends()) this.stopDevices();
      if (!this.silent && this.waitsForReport && !this.sends()) this.fallsSilent();
    }
    if (!this.reported) {
      // Its first word comes before it has looked for devices, and is about how
      // it begins, not about them: it is told how they shall be.
      this.reported = true;
      const shall: ElementMediaStatePayload = {};
      DEVICES.forEach((name) => {
        const device = this.devices[name];
        const on = device.asked && !this.onHold;
        shall[FIELD[name]] = on;
        // One that is so already it says nothing more of.
        if (data[FIELD[name]] === on && !this.onHold && !this.failed) device.report(on);
      });
      this.tell(shall);
      this.renewStopped(data);
      this.applySound();
      this.changed();
      return;
    }
    const refused: ElementMediaStatePayload = {};
    const spoke = this.microphone;
    DEVICES.forEach((name) => {
      const on = data[FIELD[name]];
      if (typeof on !== 'boolean') return;
      const device = this.devices[name];
      const mayNot =
        this.onHold || this.failed ? on && (this.onHold || !device.chosen) : device.report(on);
      if (mayNot) refused[FIELD[name]] = false;
    });
    if (Object.keys(refused).length > 0) this.tell(refused);
    this.renewStopped(data);
    // Who begins to speak hears again. That the microphone is still on, said
    // on the occasion of something else, brings no sound back.
    if (this.microphone && !spoke) this.hear(true);
    this.changed();
  }

  async toggleMicrophone(): Promise<void> {
    await this.turn('microphone', !this.microphone);
  }

  async toggleVideo(): Promise<void> {
    await this.turn('video', !this.video);
  }

  /** The microphone as it is asked for outside the page; false where it is so already. */
  setMicrophone(on: boolean): boolean {
    const { chosen } = this.devices.microphone;
    const { heard } = this.shown();
    if (on ? chosen && heard : !chosen && !heard) return false;
    this.turn('microphone', on);
    return true;
  }

  /** Who hears nobody is not heard either; hearing again leaves the microphone off. */
  toggleSound(): void {
    this.hear(!this.sound);
    const { on, chosen } = this.devices.microphone;
    if (!this.hears && (on || chosen)) this.turn('microphone', false);
  }

  setScreenshareOffered(offered: boolean): void {
    this.shareOffered = offered;
    this.changed();
  }

  /** The call is being left, or failed: its screen can no longer be shared. */
  setLeaving(): void {
    this.leaving = true;
    this.changed();
  }

  /**
   * The frame failed: its screen can no longer be shared, and until the next one
   * the buttons show the choice itself.
   */
  setFailed(): void {
    if (!this.failed) {
      this.failed = true;
      if (this.onHold) this.silence();
      const off: ElementMediaStatePayload = {};
      if (!this.onHold) {
        DEVICES.forEach((name) => {
          const { on } = this.devices[name];
          this.devices[name].showChoice();
          // One that only took too long to connect would go on sending it.
          if (on && !this.devices[name].on) off[FIELD[name]] = false;
        });
      }
      if (Object.keys(off).length > 0) this.tell(off);
    }
    this.setLeaving();
  }

  toggleScreenshare(): void {
    this.find(SHARE)?.click();
  }

  setLayout(layout: CallLayout): void {
    this.find(layoutInput(layout))?.click();
  }

  openSettings(): void {
    SETTINGS.map((id) => this.find(`[data-testid="${id}"]`))
      .find((button) => button)
      ?.click();
  }

  openReactions(): void {
    // Its button has no name of its own: it is the one with a menu right before Leave.
    let button = this.find(LEAVE)?.previousElementSibling;
    while (button && !button.hasAttribute('data-testid')) {
      if (button.hasAttribute('aria-haspopup')) {
        (button as HTMLElement).click();
        return;
      }
      button = button.previousElementSibling;
    }
  }

  private sends(): boolean {
    return DEVICES.some((name) => this.runs[name]);
  }

  private fallsSilent() {
    clearTimeout(this.silenceTimer);
    this.silent = true;
  }

  private stopDevices() {
    this.frameDevices()
      ?.stop()
      .forEach((device) => this.stopped.add(device));
  }

  /**
   * Element Call opens a stopped device anew only when it turns it on. One it was still turning on
   * as the hold began, and went on with after it, it reports as on though nothing is sent: that
   * one is turned off and on again.
   */
  private renewStopped(data: ElementMediaStatePayload) {
    if (this.onHold || this.failed || this.leaving) return;
    DEVICES.forEach((name) => {
      const device = this.devices[name];
      if (data[FIELD[name]] !== true || !device.on || !this.stopped.delete(CAPTURED[name])) return;
      if (this.frameDevices()?.has(CAPTURED[name])) return;
      device.rest();
      device.goOn();
      this.tell({ [FIELD[name]]: false });
      // Who only talks with the bar chose nothing, and may have let go of it by then.
      if (device.asked) this.tell({ [FIELD[name]]: true });
    });
  }

  /** Element Call is not waited for. It opens the devices anew when it is asked for them. */
  private silence() {
    this.stopDevices();
    this.fallsSilent();
  }

  private find<T extends HTMLElement = HTMLElement>(selector: string): T | null | undefined {
    return this.iframe.contentDocument?.querySelector<T>(selector);
  }

  private async turn(name: DeviceName, on: boolean): Promise<void> {
    this.devices[name].ask(on);
    if (!this.onHold && !this.failed) {
      this.changed();
      await this.tell({ [FIELD[name]]: on });
      return;
    }
    // No frame reports what becomes of it: the choice alone changes.
    if (!this.onHold) this.devices[name].showChoice();
    if (name === 'microphone' && on) this.hears = true;
    this.changed();
    if (this.failed && !on) await this.tell({ [FIELD[name]]: false });
  }

  /** Element Call's answer changes nothing: what became of the device is in its next report. */
  private async tell(data: ElementMediaStatePayload): Promise<void> {
    await this.call.send('io.element.device_mute', data).catch(() => undefined);
  }

  private hear(on: boolean) {
    if (this.hears === on) return;
    this.hears = on;
    this.applySound();
    this.changed();
  }

  /** Each person in the call has a sound of their own, which can come at any time. */
  private applySound() {
    const { sound } = this;
    this.iframe.contentDocument?.querySelectorAll('audio').forEach((audio) => {
      // eslint-disable-next-line no-param-reassign
      if (audio.muted === sound) audio.muted = !sound;
    });
  }

  private shown() {
    const { microphone, video } = this.devices;
    return {
      microphone: this.microphone,
      video: this.video,
      sound: this.sound,
      held: this.onHold,
      silent: this.silent,
      heard: this.onHold ? microphone.chosen : microphone.counts,
      seen: this.onHold ? video.chosen : video.counts,
    };
  }

  private refusedAs(what: 'refused' | 'told'): RefusedDevices {
    const { microphone, video } = this.devices;
    return {
      ...(microphone[what] && { audio: microphone[what] }),
      ...(video[what] && { video: video[what] }),
    };
  }

  private changed() {
    // There is Share only where the call offers it, goes on, and Element Call has it itself.
    const share = this.shareOffered && !this.leaving ? this.find(SHARE) : undefined;
    const told = this.refusedAs('told');
    const before = this.snapshot.refused;
    const next: CallControlSnapshot = {
      ...this.shown(),
      sharing: share ? share.dataset.kind === 'primary' : undefined,
      spotlight: this.find<HTMLInputElement>(layoutInput('spotlight'))?.checked ?? false,
      refused: before.audio === told.audio && before.video === told.video ? before : told,
    };
    const parts = Object.keys(next) as (keyof CallControlSnapshot)[];
    if (parts.every((part) => this.snapshot[part] === next[part])) return;
    this.snapshot = next;
    this.listeners.forEach((listener) => listener());
  }
}
