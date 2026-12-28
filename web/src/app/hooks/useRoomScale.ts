import { useSyncExternalStore } from 'react';
import { getRoomScale, onRoomScale } from '../utils/textScale';

/** How much less fits side by side at the text size in use (`getRoomScale`). */
export const useRoomScale = (): number =>
  useSyncExternalStore(onRoomScale, getRoomScale, getRoomScale);
