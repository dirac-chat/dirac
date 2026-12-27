import type { ComponentType } from 'react';
import type { RoomDetails } from '../../../../backend/protocol.gen';
import type { CallOptions } from '../../../plugins/call/CallEmbed';
import type { RunningCall } from '../../../plugins/call/running';

export type CallViewProps = {
  details: RoomDetails;
  direct: boolean;
};

/**
 * What differs between a build with Element Call and one with Dirac's own
 * calls. Everybody imports `build/element`, in whose place `vite.config.js`
 * puts `build/own` as `DIRAC_CALLS` says, so that a build has only its own.
 */
export type Calls = {
  /** Starts one try of a call. */
  start: (options: CallOptions) => RunningCall;
  /** The call of a room, in the room's place. */
  View: ComponentType<CallViewProps>;
  /** The users who speak, of a call that is `joined`. */
  useSpeakers: (call: RunningCall, joined: boolean) => Set<string>;
  /** What the page itself plays of a call, whichever room is open. Element Call's frame plays its own. */
  Sounds?: ComponentType<{ call: RunningCall }>;
  /** On a wider window the bar at the foot shows beside the call's own screen too. */
  barBesideCall: boolean;
};
