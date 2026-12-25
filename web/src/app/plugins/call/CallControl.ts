import EventEmitter from 'events';
import { CallControlState } from './CallControlState';
import type { CallBridge } from './CallBridge';
import type { CapturedDevice, CaptureAnswer } from './frameDevices';
import { ElementMediaStateDetail, ElementMediaStatePayload, ElementWidgetActions } from './types';

export enum CallControlEvent {
  StateUpdate = 'state_update',
}

type MediaDevice = CapturedDevice;

/** Devices the call does not get, and why. */
export type RefusedDevices = Partial<Record<CapturedDevice, Exclude<CaptureAnswer, 'given'>>>;

// How long after an EC mute shortcut key a device change still counts as the user's doing.
// EC reports the change only once the device is actually on, which can take a moment.
const USER_INPUT_WINDOW_MS = 10_000;

/**
 * Whether Share is shown: the frame was loaded with Element Call's screen sharing, the call is
 * not leaving, and Element Call's own Share button, which the host presses, is there.
 */
export const screenshareAvailable = (
  offered: boolean,
  leaving: boolean,
  buttonPresent: boolean
): boolean => offered && !leaving && buttonPresent;

export class CallControl extends EventEmitter implements CallControlState {
  private state: CallControlState;

  // What the user wants, from the host controls or EC's own shortcuts. EC ignores mute
  // requests until it has found devices, and whenever devices (re)appear it resets them to
  // its default (mic and, for video intents, camera on), which must not override this.
  private desiredMedia: Record<MediaDevice, boolean>;

  // When the user last pressed an EC shortcut that changes each device (m / space, v).
  private userInputAt: Record<MediaDevice, number> = { audio: 0, video: 0 };

  // Devices the user wants on that the frame was refused: shown as off, since nobody gets
  // anything of them, and asked for again only when the user switches them on.
  private refused: RefusedDevices = {};

  // What the user is told of it, and for which devices they dismissed that.
  private told: RefusedDevices = {};

  private dismissed: Record<MediaDevice, boolean> = { audio: false, video: false };

  private call: Pick<CallBridge, 'send'>;

  private iframe: HTMLIFrameElement;

  // Element Call's page: its Share button coming, going or changing state, and its whole
  // footer going (a direct call the other person left, an error page).
  private controlMutationObserver: MutationObserver;

  // Whether the frame was loaded with Element Call's screen sharing.
  private screenshareOffered = false;

  // The user pressed End, or the call is leaving or failed: nothing is shared any more.
  private leaving = false;

  // New participants bring new audio elements, which must follow the sound switch.
  private audioObserver: MutationObserver;

  // Document we listen to for layout switch `change` events.
  private observedDocument: Document | undefined;

  private readonly onDocumentChange = () => this.onControlMutation();

  // Mirrors EC's shortcuts (useCallViewKeyboardShortcuts): m toggles the mic, v the camera,
  // space is push-to-talk.
  private readonly onDocumentKey = (evt: Event) => {
    const { key, altKey, ctrlKey, metaKey, shiftKey } = evt as KeyboardEvent;
    if (altKey || ctrlKey || metaKey || shiftKey) return;
    if (key === 'm' || key === ' ') {
      this.userInputAt.audio = Date.now();
      this.dismissed.audio = false;
    }
    if (key === 'v') {
      this.userInputAt.video = Date.now();
      this.dismissed.video = false;
    }
  };

  private get document(): Document | undefined {
    return this.iframe.contentDocument ?? this.iframe.contentWindow?.document;
  }

  private get screenshareButton(): HTMLElement | undefined {
    const screenshareBtn = this.document?.querySelector(
      '[data-testid="incall_screenshare"]'
    ) as HTMLElement | null;

    return screenshareBtn ?? undefined;
  }

  private get settingsButton(): HTMLElement | undefined {
    // EC renders one settings button per screen width (the other is hidden by CSS);
    // both open the same settings modal.
    const settingsButton = (this.document?.querySelector('[data-testid="settings-bottom-left"]') ??
      this.document?.querySelector('[data-testid="settings-bottom-center"]')) as HTMLElement | null;

    return settingsButton ?? undefined;
  }

  private get reactionsButton(): HTMLElement | undefined {
    // The reactions toggle has no test id. It sits just before the leave button (an
    // optional loudspeaker button may come between them) and is the one that opens a popup.
    let el = this.document?.querySelector('[data-testid="incall_leave"]')?.previousElementSibling;
    while (el && !el.hasAttribute('data-testid')) {
      if (el.hasAttribute('aria-haspopup')) return el as HTMLElement;
      el = el.previousElementSibling;
    }

    return undefined;
  }

  private get spotlightButton(): HTMLInputElement | undefined {
    const spotlightButton = this.document?.querySelector(
      'input[value="spotlight"]'
    ) as HTMLInputElement | null;

    return spotlightButton ?? undefined;
  }

  private get gridButton(): HTMLInputElement | undefined {
    const gridButton = this.document?.querySelector(
      'input[value="grid"]'
    ) as HTMLInputElement | null;

    return gridButton ?? undefined;
  }

  constructor(
    state: CallControlState,
    call: Pick<CallBridge, 'send'>,
    iframe: HTMLIFrameElement,
    { dismissed, refused }: { dismissed?: readonly MediaDevice[]; refused?: RefusedDevices } = {}
  ) {
    super();

    dismissed?.forEach((device) => {
      this.dismissed[device] = true;
    });
    // Refused in the attempt before, which this one follows by itself.
    this.refused = { ...refused };
    this.told = Object.fromEntries(
      Object.entries(this.refused).filter(([device]) => !this.dismissed[device as MediaDevice])
    );

    this.state = state;
    this.desiredMedia = { audio: state.microphone, video: state.video };
    this.call = call;
    this.iframe = iframe;

    this.controlMutationObserver = new MutationObserver(this.onControlMutation.bind(this));
    this.audioObserver = new MutationObserver(() => {
      if (!this.sound) this.setSound(false);
    });
  }

  public getState(): CallControlState {
    return this.state;
  }

  public get microphone(): boolean {
    return this.state.microphone;
  }

  public get video(): boolean {
    return this.state.video;
  }

  public get sound(): boolean {
    return this.state.sound;
  }

  /**
   * What a new frame of the call starts with. A device is on only while it is on here and
   * the user wants it so: one switched off a moment ago, which this frame never confirmed,
   * stays off in the next. One the frame was refused is asked for again by the next.
   */
  public mediaChoices(): { microphone: boolean; video: boolean; sound: boolean } {
    return {
      microphone: this.refused.audio !== undefined || (this.microphone && this.desiredMedia.audio),
      video: this.refused.video !== undefined || (this.video && this.desiredMedia.video),
      sound: this.sound,
    };
  }

  /** What the frame was refused and the user has not asked for again since. */
  public refusals(): RefusedDevices {
    return { ...this.refused };
  }

  /** The devices whose refusal the user dismissed, for a new frame of the call to start with. */
  public dismissedDevices(): MediaDevice[] {
    return (Object.keys(this.dismissed) as MediaDevice[]).filter(
      (device) => this.dismissed[device]
    );
  }

  public get screenshare(): boolean {
    return this.state.screenshare;
  }

  public get spotlight(): boolean {
    return this.state.spotlight;
  }

  public get screenshareAvailable(): boolean {
    return this.state.screenshareAvailable;
  }

  /** Whether the frame is loaded with Element Call's screen sharing. */
  public setScreenshareOffered(offered: boolean) {
    this.screenshareOffered = offered;
    this.onControlMutation();
  }

  /** The user pressed End, or the call is leaving or failed: Share goes at once. */
  public setLeaving() {
    if (this.leaving) return;
    this.leaving = true;
    this.onControlMutation();
  }

  public async applyState() {
    await this.setMediaState({
      audio_enabled: this.desiredMedia.audio,
      video_enabled: this.desiredMedia.video,
    });
    this.setSound(this.sound);
    this.emitStateUpdate();
  }

  public startObserving() {
    this.stopObserving();

    const body = this.document?.body;
    if (body) {
      this.controlMutationObserver.observe(body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['data-kind'],
      });
    }
    // React sets the layout radios' `checked` as a property, which is not an attribute
    // mutation, so follow their `change` events instead.
    this.observedDocument = this.document;
    if (this.observedDocument?.body) {
      this.audioObserver.observe(this.observedDocument.body, { childList: true, subtree: true });
    }
    this.observedDocument?.addEventListener('change', this.onDocumentChange, true);
    this.observedDocument?.addEventListener('keydown', this.onDocumentKey, true);
    this.observedDocument?.addEventListener('keyup', this.onDocumentKey, true);

    this.onControlMutation();
  }

  private stopObserving() {
    this.controlMutationObserver.disconnect();
    this.audioObserver.disconnect();
    this.observedDocument?.removeEventListener('change', this.onDocumentChange, true);
    this.observedDocument?.removeEventListener('keydown', this.onDocumentKey, true);
    this.observedDocument?.removeEventListener('keyup', this.onDocumentKey, true);
    this.observedDocument = undefined;
  }

  public applySound() {
    this.setSound(this.sound);
  }

  private async setMediaState(state: ElementMediaStatePayload) {
    this.desiredMedia = {
      audio: state.audio_enabled ?? this.desiredMedia.audio,
      video: state.video_enabled ?? this.desiredMedia.video,
    };
    return this.call.send(ElementWidgetActions.DeviceMute, state);
  }

  private setSound(sound: boolean): void {
    const callDocument = this.iframe.contentDocument ?? this.iframe.contentWindow?.document;
    if (callDocument) {
      callDocument.querySelectorAll('audio').forEach((el) => {
        // eslint-disable-next-line no-param-reassign
        el.muted = !sound;
      });
    }
  }

  public onMediaState(evt: CustomEvent<ElementMediaStateDetail>) {
    const { data } = evt.detail;
    if (!data) return;

    const spoke = this.microphone;
    const audio = this.reconcileMedia('audio', data.audio_enabled, spoke);
    const video = this.reconcileMedia('video', data.video_enabled, this.video);
    if (audio.revert || video.revert) {
      // Only the device(s) EC reset: never resend a stale value for the other one.
      this.setMediaState({
        ...(audio.revert && { audio_enabled: false }),
        ...(video.revert && { video_enabled: false }),
      }).catch(() => undefined);
    }

    const state = new CallControlState(
      audio.shown,
      video.shown,
      this.sound,
      this.screenshare,
      this.spotlight,
      this.screenshareAvailable
    );

    this.state = state;
    this.emitStateUpdate();

    // Turning the microphone on brings the sound along. A report that it is still on, from
    // before the sound went off and took it along, does not.
    if (this.microphone && !spoke && !this.sound) {
      this.toggleSound();
    }
  }

  /**
   * What the frame's request for devices came to. Element Call keeps a refused one on, and the
   * user would speak to nobody: it is switched off there and here, until the user switches it
   * on again.
   */
  public onCaptureAnswer(answers: Partial<Record<MediaDevice, CaptureAnswer>>) {
    const off = (device: MediaDevice): boolean => {
      const answer = answers[device];
      if (!answer) return false;
      if (answer === 'given') {
        delete this.refused[device];
        this.dismissed[device] = false;
        this.tell(device, undefined);
        return false;
      }
      // After EC's own shortcut the user wants it before EC says so: EC reports a device on
      // only once it has it.
      if (!this.desiredMedia[device] && !this.justPressed(device)) return false;
      this.refused[device] = answer;
      this.tell(device, answer);
      // A report that it is on, which the user's key press announced, is no longer true.
      this.userInputAt[device] = 0;
      return true;
    };
    const before = this.told;
    const audio = off('audio');
    const video = off('video');
    if (!audio && !video) {
      if (before !== this.told) this.emitStateUpdate();
      return;
    }

    this.setMediaState({
      ...(audio && { audio_enabled: false }),
      ...(video && { video_enabled: false }),
    }).catch(() => undefined);
    this.state = new CallControlState(
      this.microphone && !audio,
      this.video && !video,
      this.sound,
      this.screenshare,
      this.spotlight,
      this.screenshareAvailable
    );
    this.emitStateUpdate();
  }

  /**
   * Whether the frame may not have the device now: it was refused, and the user has not asked for
   * it again since. Where the system asks the user (Android), it is not asked a second time.
   */
  public withholds(device: MediaDevice): boolean {
    return this.refused[device] !== undefined && !this.justPressed(device);
  }

  /** The refused devices the user is told of; another object whenever that changes. */
  public get refusedDevices(): RefusedDevices {
    return this.told;
  }

  /** The user read it: they are told again only when they asked again and were refused again. */
  public dismissRefusedDevices() {
    (Object.keys(this.told) as MediaDevice[]).forEach((device) => {
      this.dismissed[device] = true;
    });
    this.told = {};
    this.emitStateUpdate();
  }

  private tell(device: MediaDevice, reason: RefusedDevices[MediaDevice]) {
    if (this.told[device] === reason || (reason && this.dismissed[device])) return;
    const told = { ...this.told };
    if (reason) told[device] = reason;
    else delete told[device];
    this.told = told;
  }

  /** Whether the user pressed an EC shortcut for the device that EC has not answered yet. */
  private justPressed(device: MediaDevice): boolean {
    return Date.now() - this.userInputAt[device] < USER_INPUT_WINDOW_MS;
  }

  /** The user asks for a device, or does without: what they dismissed about it is over. */
  private onUserChoice(device: MediaDevice) {
    delete this.refused[device];
    this.dismissed[device] = false;
  }

  /**
   * Decides what a device change EC reported means:
   * - asked for by the user (host controls, or an EC shortcut just now): adopt it;
   * - switched off by EC itself (device gone, earpiece): show it, but keep what the user
   *   wants for when the device comes back;
   * - switched on by EC itself: that is EC resetting to its default as devices appear, so
   *   switch it back off if the user wants it off.
   */
  private reconcileMedia(
    device: MediaDevice,
    reported: boolean | undefined,
    shown: boolean
  ): { shown: boolean; revert: boolean } {
    if (reported === undefined || reported === shown) return { shown, revert: false };

    const byUser = this.justPressed(device);
    this.userInputAt[device] = 0;
    if (byUser || reported === this.desiredMedia[device]) {
      this.desiredMedia[device] = reported;
      return { shown: reported, revert: false };
    }
    return { shown: false, revert: reported };
  }

  public onControlMutation() {
    const button = this.screenshareButton;
    const available = screenshareAvailable(this.screenshareOffered, this.leaving, !!button);
    const screenshare = available && button?.getAttribute('data-kind') === 'primary';
    const spotlight: boolean = this.spotlightButton?.checked ?? false;
    const { state } = this;
    if (
      state.screenshare === screenshare &&
      state.spotlight === spotlight &&
      state.screenshareAvailable === available
    ) {
      return;
    }

    this.state = new CallControlState(
      this.microphone,
      this.video,
      this.sound,
      screenshare,
      spotlight,
      available
    );
    this.emitStateUpdate();
  }

  // Each toggle only names its own device, so it never re-asserts a stale value for the other.
  public toggleMicrophone() {
    this.onUserChoice('audio');
    return this.setMediaState({ audio_enabled: !this.microphone });
  }

  public toggleVideo() {
    this.onUserChoice('video');
    return this.setMediaState({ video_enabled: !this.video });
  }

  public toggleSound() {
    const sound = !this.sound;

    this.setSound(sound);

    const state = new CallControlState(
      this.microphone,
      this.video,
      sound,
      this.screenshare,
      this.spotlight,
      this.screenshareAvailable
    );
    this.state = state;
    this.emitStateUpdate();

    if (!this.sound && this.microphone) {
      this.toggleMicrophone();
    }
  }

  public toggleScreenshare() {
    this.screenshareButton?.click();
  }

  public toggleSpotlight() {
    // Read the live state: EC can switch layout by itself (e.g. on screenshare).
    if (this.spotlightButton?.checked) {
      this.gridButton?.click();
    } else {
      this.spotlightButton?.click();
    }
    this.onControlMutation();
  }

  public toggleReactions() {
    this.reactionsButton?.click();
  }

  public toggleSettings() {
    this.settingsButton?.click();
  }

  public dispose() {
    this.stopObserving();
  }

  private emitStateUpdate() {
    this.emit(CallControlEvent.StateUpdate);
  }
}
