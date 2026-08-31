import { Descendant } from 'slate';
import { Room } from 'matrix-js-sdk';
import { createStore } from 'jotai';
import { safeFile } from '../../utils/mimeTypes';
import { encryptFile } from '../../utils/matrix';
import { fulfilledPromiseSettledResult } from '../../utils/common';
import {
  roomIdToMsgDraftAtomFamily,
  roomIdToUploadItemsAtomFamily,
  TUploadItem,
} from '../../state/room/roomInputDrafts';
import { BlockType } from '../../components/editor';

type JotaiStore = ReturnType<typeof createStore>;

export type PendingShare = {
  files: File[];
  text?: string;
  /** Native enqueue time (epoch ms); used to expire abandoned shares. */
  receivedAt?: number;
};

// Mirrors RoomInput.handleFiles: wrap each File in a TUploadItem (encrypting
// first for E2E rooms) so it lands in the room's normal upload board.
const buildUploadItems = async (room: Room, files: File[]): Promise<TUploadItem[]> => {
  const safeFiles = files.map(safeFile);
  const items: TUploadItem[] = [];

  if (room.hasEncryptionStateEvent()) {
    const encFiles = fulfilledPromiseSettledResult(
      await Promise.allSettled(safeFiles.map((f) => encryptFile(f)))
    );
    encFiles.forEach((ef) =>
      items.push({
        id: window.crypto.randomUUID(),
        ...ef,
        metadata: { markedAsSpoiler: false },
        animatedThumbnail: { status: 'idle' },
      })
    );
  } else {
    safeFiles.forEach((f) =>
      items.push({
        id: window.crypto.randomUUID(),
        file: f,
        originalFile: f,
        encInfo: undefined,
        metadata: { markedAsSpoiler: false },
        animatedThumbnail: { status: 'idle' },
      })
    );
  }

  return items;
};

export const textToDraft = (text: string): Descendant[] =>
  text.split('\n').map((line) => ({
    type: BlockType.Paragraph,
    children: [{ text: line }],
  }));

/**
 * Drop a received share into a target room's composer: shared files become
 * pending uploads on the room's upload board, shared text becomes the message
 * draft. Nothing is sent — the user reviews and hits send. Works on any room's
 * atoms (keyed by roomId), so it can stage into a room before navigating to it.
 */
export const stageShareToRoom = async (
  store: JotaiStore,
  room: Room,
  share: PendingShare
): Promise<void> => {
  if (share.files.length > 0) {
    const items = await buildUploadItems(room, share.files);
    store.set(roomIdToUploadItemsAtomFamily(room.roomId), { type: 'PUT', item: items });
  }
  if (share.text) {
    store.set(roomIdToMsgDraftAtomFamily(room.roomId), textToDraft(share.text));
  }
};
