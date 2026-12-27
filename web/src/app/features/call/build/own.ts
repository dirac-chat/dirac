import { OwnCall } from '../../../plugins/own-call/OwnCall';
import { CallSounds } from '../../own-call/CallSounds';
import { OwnCallView } from '../../own-call/OwnCallView';
import { useOwnSpeakers } from '../../own-call/useStage';
import type { Calls } from './types';

/** Dirac's own calls. See `types.ts`. */
export const calls: Calls = {
  start: (options) => new OwnCall(options),
  View: OwnCallView,
  useSpeakers: useOwnSpeakers,
  Sounds: CallSounds,
  // Its screen has all of the bar.
  barBesideCall: false,
};
