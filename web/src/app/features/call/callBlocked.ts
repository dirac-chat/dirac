/** What decides whether a room's call can be started or joined here. */
export type CallFacts = {
  /** The owner of the Dirac server turned calls off. */
  offOnServer: boolean;
  /** Calls are turned off in the desktop app's settings. */
  offInSettings: boolean;
  webrtcMissing: boolean;
  /** Whether the account may write its call membership in the room. */
  canCall: boolean;
  /** This window is in another room's call. */
  inOtherCall: boolean;
  /** This very device is in the room's call, from another window. */
  inOtherWindow: boolean;
  /** Others are in the call. */
  ongoing: boolean;
  /** Whether the homeserver has a call server; undefined while that is not known. */
  livekit: boolean | undefined;
};

export type CallBlock =
  | 'server'
  | 'settings'
  | 'engine'
  | 'permission'
  | 'busy'
  | 'elsewhere'
  | 'asking'
  | 'unsupported';

/** The first reason there can be no call, in the order in which one would have to go. */
export const callBlocked = (facts: CallFacts): CallBlock | undefined => {
  if (facts.offOnServer) return 'server';
  if (facts.offInSettings) return 'settings';
  if (facts.webrtcMissing) return 'engine';
  if (!facts.canCall) return 'permission';
  if (facts.inOtherCall) return 'busy';
  if (facts.inOtherWindow) return 'elsewhere';
  // A call others are in shows that calls work.
  if (facts.ongoing || facts.livekit) return undefined;
  return facts.livekit === undefined ? 'asking' : 'unsupported';
};

/** The reason as the hint of a room's call button. */
export const CALL_BLOCK_HINT: Record<CallBlock, string> = {
  server: 'Calls are off on this Dirac server',
  settings: 'Calls are turned off in Settings, under Desktop App',
  engine: "This system's web engine cannot make calls",
  permission: "You don't have permission to call here",
  busy: 'End the current call to call here',
  elsewhere: 'You are in this call in another window',
  asking: 'Asking your homeserver whether it supports calling…',
  unsupported: 'Your homeserver does not support calling',
};

/** What a voice room says under its buttons, and how much it matters. */
export type RoomLine = { text: string; tone?: 'Warning' | 'Critical' };

const warning = (text: string): RoomLine => ({ text, tone: 'Warning' });

const LINES = {
  engine: warning("This system's web engine cannot make calls: it was built without WebRTC."),
  elsewhere: warning('You are in a call in another window — End it there to join here!'),
  ended: warning('This call has ended.'),
  busy: warning('Already in another call — End the current call to join!'),
  permission: { text: "You don't have permission to join!" },
  asking: { text: CALL_BLOCK_HINT.asking },
  unsupported: {
    text: 'Your homeserver does not support calling. But you can still join call started by others.',
    tone: 'Critical',
  },
  empty: { text: 'Voice chat’s empty — Be the first to hop in!' },
} satisfies Record<string, RoomLine>;

/**
 * Why there is no call in a voice room, or that nobody is in it; `relay` for
 * what takes more than a line. That calls are off is said beside this, by
 * `addressLine`. `refused` is what became of the last try; what a replaced
 * identity held is asked about in a dialog.
 */
export const roomLine = (
  facts: CallFacts,
  refused?: 'elsewhere' | 'ended' | 'relay' | 'replaced'
): RoomLine | 'relay' | undefined => {
  if (facts.webrtcMissing) return LINES.engine;
  if (facts.inOtherWindow) return LINES.elsewhere;
  if (refused && refused !== 'replaced') return refused === 'relay' ? refused : LINES[refused];
  if (facts.inOtherCall) return LINES.busy;
  if (!facts.canCall) return LINES.permission;
  if (facts.ongoing) return undefined;
  if (facts.livekit) return LINES.empty;
  return facts.livekit === undefined ? LINES.asking : LINES.unsupported;
};

/** What decides who learns this device's address from a call. */
export type AddressFacts = {
  /** How the Dirac server's owner has calls connect; undefined without such a server. */
  owner: string | undefined;
  /** As the desktop app's settings have it, once they are read. */
  disabled: boolean;
  proxied: boolean;
};

/** What a call from here tells of this device's address, or that calls are off for it. */
export const addressLine = ({ owner, disabled, proxied }: AddressFacts): string | undefined => {
  if (owner === 'off') return 'Calls are off on this Dirac server.';
  if (owner === 'direct') {
    return "This call connects from this device directly: the call's server sees its IP address.";
  }
  if (disabled) {
    return 'Calls are turned off in Settings, under Desktop App, so that they cannot show your IP address.';
  }
  return proxied
    ? 'You are using a proxy, but calls use WebRTC, which connects directly and may reveal your IP address to call servers and participants.'
    : undefined;
};
