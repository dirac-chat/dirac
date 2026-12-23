import { CallControlState } from './CallControlState';
import { CallDevice } from './CallDevice';
import type { ElementMediaStateDetail, ElementMediaStatePayload } from './types';

type DeviceName = 'microphone' | 'video';
type CallLayout = 'spotlight' | 'grid';

/** The parts of Element Call's page that the app reads and presses. */
const FOOTER = '[data-testid="footer-container"]';
const SHARE = '[data-testid="incall_screenshare"]';
const LEAVE = '[data-testid="incall_leave"]';
const SETTINGS = ['settings-bottom-left', 'settings-bottom-center'];
const layoutInput = (layout: CallLayout) => `input[type="radio"][value="${layout}"]`;

const FIELD = { microphone: 'audio_enabled', video: 'video_enabled' } as const;

/** Whether Share shows: the call offers it, goes on, and Element Call has its own button. */
export const screenshareAvailable = (
  offered: boolean,
  leaving: boolean,
  buttonThere: boolean
): boolean => offered && !leaving && buttonThere;

/** What the buttons of a call show. */
export type CallControlSnapshot = {
  microphone: boolean;
  video: boolean;
  sound: boolean;
  /** Whether the screen is shared; undefined where there is no Share. */
  sharing?: boolean;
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

  private snapshot: CallControlSnapshot;

  private readonly listeners = new Set<() => void>();

  private stopObserving: (() => void) | undefined;

  constructor(
    state: CallControlState,
    call: { send: (action: string, data: Record<string, unknown>) => Promise<unknown> },
    iframe: HTMLIFrameElement
  ) {
    this.devices = {
      microphone: new CallDevice(state.microphone),
      video: new CallDevice(state.video),
    };
    this.hears = state.sound;
    this.call = call;
    this.iframe = iframe;
    this.snapshot = { microphone: state.microphone, video: state.video, sound: state.sound };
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
  mediaChoices(): CallControlState {
    const { microphone, video } = this.devices;
    return { microphone: microphone.choice, video: video.choice, sound: this.hears };
  }

  /** Follows Element Call's page, once it is there. */
  startObserving(): void {
    this.dispose();
    const page = this.iframe.contentDocument;
    if (!page) return;
    const onKeyDown = (event: Event) => {
      const { key } = event as KeyboardEvent;
      if (key === 'm' || key === ' ') this.devices.microphone.key();
      else if (key === 'v') this.devices.video.key();
    };
    // Letting go of the space bar ends push-to-talk.
    const onKeyUp = (event: Event) => {
      if ((event as KeyboardEvent).key === ' ') this.devices.microphone.key();
    };
    page.addEventListener('keydown', onKeyDown, true);
    page.addEventListener('keyup', onKeyUp, true);
    const look = () => {
      this.applySound();
      this.changed();
    };
    const observer = new MutationObserver(look);
    observer.observe(page, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-kind'],
    });
    this.stopObserving = () => {
      observer.disconnect();
      page.removeEventListener('keydown', onKeyDown, true);
      page.removeEventListener('keyup', onKeyUp, true);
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
    const refused: ElementMediaStatePayload = {};
    (['microphone', 'video'] as const).forEach((name) => {
      const on = data[FIELD[name]];
      if (typeof on !== 'boolean') return;
      if (this.devices[name].report(on)) refused[FIELD[name]] = false;
    });
    // The microphone turned on with its key brings the sound back, as its button does.
    if (data.audio_enabled && this.microphone && !this.hears && this.devices.microphone.choice) {
      this.hear(true);
    }
    if (Object.keys(refused).length > 0) this.tell(refused);
    this.changed();
  }

  async toggleMicrophone(): Promise<void> {
    const on = !this.microphone;
    if (on) this.hear(true);
    await this.turn('microphone', on);
  }

  async toggleVideo(): Promise<void> {
    await this.turn('video', !this.video);
  }

  /** Who hears nobody is not heard either; hearing again leaves the microphone off. */
  toggleSound(): void {
    this.hear(!this.hears);
    const { microphone } = this.devices;
    if (!this.hears && (microphone.on || microphone.choice)) this.turn('microphone', false);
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

  /** How the people in the call are laid out now, where that can be chosen. */
  get layout(): CallLayout | undefined {
    if (this.find<HTMLInputElement>(layoutInput('spotlight'))?.checked) return 'spotlight';
    return this.find<HTMLInputElement>(layoutInput('grid'))?.checked ? 'grid' : undefined;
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

  private changed() {
    const share = this.find(`${FOOTER} ${SHARE}`);
    const next: CallControlSnapshot = {
      microphone: this.microphone,
      video: this.video,
      sound: this.hears,
      sharing: screenshareAvailable(this.shareOffered, this.leaving, !!share)
        ? share?.dataset.kind === 'primary'
        : undefined,
    };
    const before = this.snapshot;
    if (
      before.microphone === next.microphone &&
      before.video === next.video &&
      before.sound === next.sound &&
      before.sharing === next.sharing
    ) {
      return;
    }
    this.snapshot = next;
    this.listeners.forEach((listener) => listener());
  }
}
