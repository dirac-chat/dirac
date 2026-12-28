import type { CallPreferences } from '../../state/callPreferences';
import type { CallControlSnapshot, RefusedDevices } from '../call/CallControl';
import type { CapturedDevice } from '../call/frameDevices';
import type { RunningControl } from '../call/running';
import type { Asked, Device, Devices } from './engine';

/** What the app calls each where it is refused. */
const CAPTURED = { microphone: 'audio', camera: 'video' } as const;
const DEVICES = ['microphone', 'camera'] as const;

type Refused = Devices['refused'];

const without = (refused: Refused, device: Device): Refused =>
  Object.fromEntries(Object.entries(refused).filter(([name]) => name !== device));

/**
 * The devices after the user's word, by the rules of the native part
 * (`CallDevices.kt`), for a call it does not run yet or no more: who speaks
 * hears too, who hears nobody is not heard either, and a hold changes no choice.
 */
export const devicesAfter = (
  before: Devices,
  what: Device | 'sound' | 'hold',
  on: boolean
): Devices => {
  const chosen = { ...before.chosen };
  let { held, refused } = before;
  if (what === 'hold') held = on;
  else {
    chosen[what] = on;
    if (what === 'microphone' && on) chosen.sound = true;
    if (what === 'sound' && !on) chosen.microphone = false;
    if (what !== 'sound') refused = without(refused, what);
    else if (!on) refused = without(refused, 'microphone');
  }
  return {
    held,
    refused,
    chosen,
    microphone: chosen.microphone && !held,
    camera: chosen.camera && !held,
    sound: chosen.sound && !held,
  };
};

type Before = { refused?: RefusedDevices; dismissed?: readonly CapturedDevice[]; held?: boolean };

/** The devices, the sound and the view of one of Dirac's own calls. */
export class OwnControl implements RunningControl {
  private devices: Devices;

  /** What was refused in the try before, until the user asks for it again. */
  private refusedBefore: Refused;

  /** The devices whose refusal the user has read. */
  private readonly dismissed: Set<CapturedDevice>;

  /** How often the user, or the system, asked for each device to be on or off. */
  private readonly words = { microphone: 0, camera: 0 };

  /** The mutes outside the page that it knows of: none before the native part has said a word. */
  private mutes = 0;

  /** The user's mute, until the native part has said that it is so. */
  private muting = false;

  private spotlight = false;

  /** The native part has the call: what is asked goes there, and what is so comes from there. */
  private runs = false;

  private snapshot: CallControlSnapshot;

  private readonly listeners = new Set<() => void>();

  private readonly send: (asked: Asked) => void;

  /** Asks Android for a device, if it was never asked; the native part sees what came of it. */
  private readonly allow: (device: Device) => Promise<unknown>;

  constructor(
    begins: CallPreferences,
    { refused = {}, dismissed = [], held = false }: Before,
    send: (asked: Asked) => void,
    allow: (device: Device) => Promise<unknown>
  ) {
    const chosen = { microphone: begins.microphone, camera: begins.video, sound: begins.sound };
    this.devices = {
      microphone: chosen.microphone && !held,
      camera: chosen.camera && !held,
      sound: chosen.sound && !held,
      held,
      chosen,
      refused: {},
    };
    this.refusedBefore = {
      ...(refused.audio && { microphone: refused.audio }),
      ...(refused.video && { camera: refused.video }),
    };
    this.dismissed = new Set(dismissed);
    this.send = send;
    this.allow = allow;
    this.snapshot = this.shown();
  }

  get held(): boolean {
    return this.devices.held;
  }

  readonly getSnapshot = (): CallControlSnapshot => this.snapshot;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** What the call begins with: nothing the try before was refused. */
  get begins(): Devices['chosen'] {
    return this.devices.chosen;
  }

  /** The native part takes the call, as it is now. */
  started(): void {
    this.runs = true;
  }

  /** The native part has no call any more: the choice alone shows, and changes. */
  stopped(): void {
    this.runs = false;
    if (this.muting) this.devices = devicesAfter(this.devices, 'microphone', false);
    this.muting = false;
    this.changed();
  }

  /** A last word on a try that was given up: a mute outside the page still counts. */
  heardLate({ mutes = 0 }: { mutes?: number }): void {
    if (this.runs || mutes <= this.mutes) return;
    this.mutedOutside(mutes);
    this.devices = devicesAfter(this.devices, 'microphone', false);
    this.changed();
  }

  /** What was asked or refused before is over. */
  private mutedOutside(mutes: number): void {
    this.mutes = mutes;
    this.words.microphone += 1;
    this.refusedBefore = without(this.refusedBefore, 'microphone');
  }

  /** The devices as the native part has them. */
  heard({
    microphone,
    camera,
    sound,
    held,
    chosen,
    refused,
    mutes = 0,
  }: Devices & { mutes?: number }): void {
    if (!this.runs) return;
    if (mutes > this.mutes) this.mutedOutside(mutes);
    if (!chosen.microphone && !refused.microphone) this.muting = false;
    // One that was turned on outside the page is not refused any more.
    DEVICES.filter((device) => chosen[device]).forEach((device) => {
      this.refusedBefore = without(this.refusedBefore, device);
    });
    this.devices = { microphone, camera, sound, held, chosen, refused };
    this.changed();
  }

  /** Android gives none of these: they are off, and the user is told. */
  refuse(devices: readonly Device[]): void {
    if (devices.length === 0) return;
    devices.forEach((device) => {
      this.devices = devicesAfter(this.devices, device, false);
      this.refusedBefore = { ...this.refusedBefore, [device]: 'blocked' };
    });
    this.changed();
  }

  /** How the same call begins in its next try. */
  mediaChoices(): CallPreferences {
    const { chosen } = this.devices;
    const refused = this.allRefused();
    return {
      microphone: !this.muting && (chosen.microphone || refused.microphone !== undefined),
      video: chosen.camera || refused.camera !== undefined,
      sound: chosen.sound,
    };
  }

  refusals(): RefusedDevices {
    return this.refusedAs(() => true);
  }

  dismissedDevices(): CapturedDevice[] {
    return [...this.dismissed];
  }

  hold(): void {
    this.turn('hold', true);
  }

  resume(): void {
    this.turn('hold', false);
  }

  dismissRefusedDevices(): void {
    const refused = this.allRefused();
    DEVICES.forEach((name) => refused[name] && this.dismissed.add(CAPTURED[name]));
    this.changed();
  }

  async toggleMicrophone(): Promise<void> {
    await this.choose('microphone', !this.devices.microphone);
  }

  async toggleVideo(): Promise<void> {
    await this.choose('camera', !this.devices.camera);
  }

  /**
   * The microphone as it is asked for outside the page; false where it is so already. A mute is sent
   * even then: an unmute may be on its way.
   */
  setMicrophone(on: boolean): boolean {
    const changes = this.snapshot.heard !== on;
    if (changes || !on) this.choose('microphone', on);
    return changes;
  }

  toggleSound(): void {
    // Who hears nobody is not heard either, whatever the system still asks the user.
    if (this.devices.sound) {
      this.words.microphone += 1;
      this.refusedBefore = without(this.refusedBefore, 'microphone');
    }
    this.turn('sound', !this.devices.sound);
  }

  /** No screen is shared from here yet: the buttons offer none. */
  // eslint-disable-next-line class-methods-use-this
  toggleScreenshare(): void {}

  setSpotlight(on: boolean): void {
    this.spotlight = on;
    this.changed();
  }

  private async choose(device: Device, on: boolean): Promise<void> {
    this.words[device] += 1;
    const word = this.words[device];
    const { mutes } = this;
    if (on) await this.allow(device);
    // Asked for otherwise while the system asked the user.
    if (this.words[device] !== word) return;
    this.refusedBefore = without(this.refusedBefore, device);
    this.dismissed.delete(CAPTURED[device]);
    this.turn(device, on, mutes);
  }

  private turn(what: Device | 'sound' | 'hold', on: boolean, mutes = this.mutes): void {
    if (this.runs) {
      if (what === 'microphone' || (what === 'sound' && !on)) this.muting = !on;
      if (what === 'microphone' && on) this.send({ what, on, mutes });
      else this.send({ what, on });
      // A refusal of the try before is gone with the press.
      this.changed();
      return;
    }
    this.devices = devicesAfter(this.devices, what, on);
    this.changed();
  }

  private allRefused(): Refused {
    return { ...this.refusedBefore, ...this.devices.refused };
  }

  private refusedAs(counts: (device: CapturedDevice) => boolean): RefusedDevices {
    const { microphone, camera } = this.allRefused();
    return {
      ...(microphone && counts('audio') && { audio: microphone }),
      ...(camera && counts('video') && { video: camera }),
    };
  }

  private shown(): CallControlSnapshot {
    const { microphone, camera, sound, held, chosen } = this.devices;
    return {
      microphone,
      video: camera,
      sound,
      sharing: undefined,
      spotlight: this.spotlight,
      refused: this.refusedAs((device) => !this.dismissed.has(device)),
      held,
      silent: held,
      heard: held ? chosen.microphone : microphone,
      seen: held ? chosen.camera : camera,
    };
  }

  private changed() {
    const before = this.snapshot;
    const next = this.shown();
    if (next.refused.audio === before.refused.audio && next.refused.video === before.refused.video)
      next.refused = before.refused;
    const parts = Object.keys(next) as (keyof CallControlSnapshot)[];
    if (parts.every((part) => before[part] === next[part])) return;
    this.snapshot = next;
    this.listeners.forEach((listener) => listener());
  }
}
