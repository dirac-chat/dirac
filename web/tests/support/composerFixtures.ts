import { getDefaultStore } from 'jotai';
import { stageShareToRoom } from '../../src/app/features/share/stageShare';

export const shareText = (account: string, roomId: string, text: string) =>
  stageShareToRoom(getDefaultStore(), account, roomId, { files: [], text });
