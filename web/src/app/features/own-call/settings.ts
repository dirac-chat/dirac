import { useMemo } from 'react';
import { useSetting } from '../../state/preferences';

/** How the screen of a call is, for all calls. */
export type CallScreenSettings = {
  /** One's own tile shows beside the others'. */
  ownTile: boolean;
  reactions: boolean;
  /** How long each hand has been up. */
  waitTimes: boolean;
  sounds: boolean;
  /** From 0 to 1. */
  soundsVolume: number;
};

export const useCallScreenSettings = (): CallScreenSettings => {
  const [ownTile] = useSetting('callOwnTile');
  const [reactions] = useSetting('callReactions');
  const [waitTimes] = useSetting('callWaitTimes');
  const [sounds] = useSetting('callSounds');
  const [percent] = useSetting('callSoundsVolume');
  return useMemo(
    () => ({ ownTile, reactions, waitTimes, sounds, soundsVolume: percent / 100 }),
    [ownTile, reactions, waitTimes, sounds, percent]
  );
};
