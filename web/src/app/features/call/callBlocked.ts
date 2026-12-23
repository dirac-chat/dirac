/** What decides whether a room's call can be started or joined here. */
export type CallFacts = {
  /** The owner of the Dirac server turned calls off. */
  offOnServer: boolean;
  /** Calls are disabled in the desktop app's settings. */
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
  settings: 'Calls are disabled in Desktop settings',
  engine: "This system's web engine cannot make calls",
  permission: "You don't have permission to call here",
  busy: 'End the current call to call here',
  elsewhere: 'You are in this call in another window',
  asking: 'Asking your homeserver whether it supports calling…',
  unsupported: 'Your homeserver does not support calling',
};

/** The reason as a voice room says it. */
export const CALL_BLOCK_LINE: Record<CallBlock, string> = {
  server: 'Calls are off on this Dirac server.',
  settings: 'Calls are disabled in Desktop settings.',
  engine: "This system's web engine cannot make calls.",
  permission: "You don't have permission to join!",
  busy: 'Already in another call — End the current call to join!',
  elsewhere: 'You are in a call in another window — End it there to join here!',
  asking: 'Asking your homeserver whether it supports calling…',
  unsupported:
    'Your homeserver does not support calling. You can still join calls others start here.',
};
