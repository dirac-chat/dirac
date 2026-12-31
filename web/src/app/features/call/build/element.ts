import { CallEmbed } from '../../../plugins/call/CallEmbed';
import { useCallSpeakers } from '../../../plugins/call/hooks';
import { CallView } from '../CallView';
import type { Calls } from './types';

/** Calls with Element Call. See `types.ts`. */
export const calls: Calls = {
  start: (options) => new CallEmbed(options),
  View: CallView,
  // Every call of this build is one of these.
  useSpeakers: (call, joined) => useCallSpeakers(call as CallEmbed, joined),
  barBesideCall: true,
  useLeast: () => undefined,
};
