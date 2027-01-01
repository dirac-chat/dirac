import type { RingRef } from '../../../backend/protocol.gen';

// What runs one of Dirac's own calls: the app's native part, which has the
// connections, the microphone, the camera and the sound
// (`src-tauri/plugins/tauri-plugin-own-calls`, reached by
// `utils/shellOwnCall.ts`). Another platform gives the same with its own.

export type Device = 'microphone' | 'camera';

/** What is on, what the user chose, and what the system refused of that. */
export type Devices = {
  microphone: boolean;
  camera: boolean;
  /** Whether the others are heard. */
  sound: boolean;
  /** A phone call holds the call: nothing is on, whatever is chosen. */
  held: boolean;
  chosen: { microphone: boolean; camera: boolean; sound: boolean };
  refused: Partial<Record<Device, 'blocked' | 'unavailable'>>;
};

/** Somebody in the call: one device of a user. */
export type Person = {
  id: string;
  userId: string;
  deviceId: string;
  own: boolean;
  /** Since when their hand is up, in milliseconds since the epoch. */
  hand?: number;
  /** Not there until it is known. */
  microphone?: boolean;
  camera: boolean;
  /** They share their screen. */
  share: boolean;
  speaks: boolean;
  /** As the user set them for this call, once they did. */
  muted?: boolean;
  volume?: number;
};

/** All of the call as it is now. */
export type EngineState = Devices & {
  /** This device's membership is written. */
  joined: boolean;
  /** The other person of a direct chat is rung now. */
  ringing: boolean;
  /** It is, and the way to the media server is not there now. */
  reconnecting: boolean;
  /**
   * Something the user has on reaches nobody, as the connection is being taken up again; the
   * others can still be heard. One that does not say so knows of none.
   */
  keptBack?: boolean;
  /**
   * Sound and pictures have had a way in this call, whether or not anybody sends any. One that
   * does not say so does not know.
   */
  arrived?: boolean;
  /** How often it was muted outside the page, where the page is not asked for that. */
  mutes?: number;
  /** The front camera, rather than the back one. */
  front: boolean;
  /** Everybody, whoever came first at the front. */
  people: Person[];
};

/** How a call begins: `own_call::Begin` in the backend. */
type Begin = {
  video: boolean;
  /** What the room is told of a call that nobody is in yet. */
  ring?: 'ring' | 'notification';
  answering?: RingRef;
  launch?: string;
};

export type EngineStart = {
  call: string;
  account: string;
  roomId: string;
  begin: Begin;
  microphone: boolean;
  camera: boolean;
  sound: boolean;
  held: boolean;
  /** Others see one's own background blurred. */
  blur: boolean;
};

export type Asked =
  | { what: 'camera' | 'sound' | 'hold' | 'hand' | 'blur'; on: boolean }
  /** An unmute counts only if the page knew of every mute outside it as the user pressed. */
  | { what: 'microphone'; on: boolean; mutes?: number }
  /** How somebody is heard here. */
  | { what: 'hear'; person: string; on: boolean; volume: number }
  | { what: 'react'; emoji: string; name: string }
  | { what: 'flip' | 'hangUp' | 'close' };

export type EngineHears = {
  state: (state: EngineState) => void;
  reaction: (from: string, emoji: string) => void;
  /** It is over; `code` is empty where the user hung up. */
  ended: (end: { code: string; message: string }) => void;
};

/** Runs one call at a time. Each has a name, and nothing of one reaches another. */
export type Engine = {
  /** Hears of the call named `call`, until the returned function is called. */
  listen: (call: string, hears: EngineHears) => Promise<() => void>;
  start: (start: EngineStart) => Promise<void>;
  ask: (call: string, asked: Asked) => Promise<void>;
};
