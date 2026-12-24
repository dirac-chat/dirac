import { hiddenMediaKey, revealedMediaKey } from '../../state/hiddenMedia';
import { useMediaVisibility } from '../../state/hooks/hiddenMedia';
import type { Seen } from './ownPictures';

/** Whether it is hidden from the user where it was used: then it is not offered. */
export const useSeenHidden = (seen: Pick<Seen, 'mxc' | 'senderId' | 'markedAsSpoiler'>): boolean =>
  useMediaVisibility({
    hideKey: hiddenMediaKey(seen.mxc),
    revealKey: revealedMediaKey(seen.mxc),
    senderId: seen.senderId,
    markedAsSpoiler: seen.markedAsSpoiler,
  }).blurred;
