import type { CallPreferences } from '../../state/callPreferences';
import { CallDevice, type Refusal } from './CallDevice';
import type { CapturedDevice, CaptureAnswer } from './frameDevices';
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

/** Devices the call does not get, and why. */
export type RefusedDevices = Partial<Record<CapturedDevice, Refusal>>;

/** What the frame before was refused, and which of it the user has read. */
type RefusedBefore = { refused?: RefusedDevices; dismissed?: readonly CapturedDevice[] };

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
};

/**
 * The devices, the sound and the menus of the call in one frame. The devices
 * are Element Call's: it is asked with `io.element.device_mute` and reports
 * back with the same. For the rest its page is worked directly.
 */
export class CallControl {
  private readonly devices: Record<DeviceName, CallDevice>;

  private hears: boolean;

  private readonly call: {
    send: (action: string, data: Record<string, unknown>) => Promise<unknown>;
  };

  private readonly iframe: HTMLIFrameElement;

  private shareOffered = false;

  private leaving = false;

  /** Element Call has reported its devices once. */
  private reported = false;

  private snapshot: CallControlSnapshot;

  private readonly listeners = new Set<() => void>();

  private stopObserving: (() => void) | undefined;

  constructor(
    begins: CallPreferences,
    call: { send: (action: string, data: Record<string, unknown>) => Promise<unknown> },
    iframe: HTMLIFrameElement,
    { refused = {}, dismissed = [] }: RefusedBefore = {}
  ) {
    this.devices = {
      microphone: new CallDevice(begins.microphone, refused.audio, dismissed.includes('audio')),
      video: new CallDevice(begins.video, refused.video, dismissed.includes('video')),
    };
    this.hears = begins.sound;
    this.call = call;
    this.iframe = iframe;
    this.snapshot = { ...begins, spotlight: false, refused: this.refusedAs('told') };
  }

  get microphone(): boolean {
    return this.devices.microphone.on;
  }

  get video(): boolean {
    return this.devices.video.on;
  }

  get sound(): boolean {
    return this.hears;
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
      const { type, key, altKey, ctrlKey, metaKey, shiftKey } = event as KeyboardEvent;
      // With one of these it is a shortcut of something else, which Element Call leaves alone.
      if (altKey || ctrlKey || metaKey || shiftKey) return;
      // The space bar is held to talk: letting go of it means something too.
      if (key === ' ' || (key === 'm' && type === 'keydown')) this.devices.microphone.key();
      else if (key === 'v' && type === 'keydown') this.devices.video.key();
    };
    page.addEventListener('keydown', onKey, true);
    page.addEventListener('keyup', onKey, true);
    const look = () => {
      // Someone who comes brings a sound of their own, which is not heard either.
      if (!this.hears) this.applySound();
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
    if (!this.reported) {
      // Its first word comes before it has looked for devices, and says that
      // all are off. That is no news of them: it is told how they shall be.
      this.reported = true;
      const { microphone, video } = this.devices;
      this.tell({ audio_enabled: microphone.asked, video_enabled: video.asked });
      this.applySound();
      return;
    }
    const data: ElementMediaStatePayload = event.detail.data ?? {};
    const refused: ElementMediaStatePayload = {};
    const spoke = this.microphone;
    DEVICES.forEach((name) => {
      const on = data[FIELD[name]];
      if (typeof on !== 'boolean') return;
      if (this.devices[name].report(on)) refused[FIELD[name]] = false;
    });
    if (Object.keys(refused).length > 0) this.tell(refused);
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

  /** Who hears nobody is not heard either; hearing again leaves the microphone off. */
  toggleSound(): void {
    this.hear(!this.hears);
    if (!this.hears && this.microphone) this.turn('microphone', false);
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

  private find<T extends HTMLElement = HTMLElement>(selector: string): T | null | undefined {
    return this.iframe.contentDocument?.querySelector<T>(selector);
  }

  private async turn(name: DeviceName, on: boolean): Promise<void> {
    this.devices[name].ask(on);
    await this.tell({ [FIELD[name]]: on });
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
    this.iframe.contentDocument?.querySelectorAll('audio').forEach((audio) => {
      // eslint-disable-next-line no-param-reassign
      if (audio.muted === this.hears) audio.muted = !this.hears;
    });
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
      microphone: this.microphone,
      video: this.video,
      sound: this.hears,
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
