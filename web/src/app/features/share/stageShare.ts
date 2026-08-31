import { Descendant, Element, Node } from 'slate';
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
 * Append shared text to an existing draft as one continuous message (so
 * sharing several links in a row builds a single send): the new text's first
 * line fuses onto the draft's last paragraph, space-separated when the two
 * would otherwise touch, and any further lines stay paragraphs of their own.
 * A non-paragraph tail block (list, quote, …) can't take inline text, so the
 * new text starts on its own paragraph after it.
 */
export const appendTextToDraft = (draft: Descendant[], text: string): Descendant[] => {
  const addition = textToDraft(text);
  if (draft.length === 0) return addition;

  const last = draft[draft.length - 1];
  if (!Element.isElement(last) || last.type !== BlockType.Paragraph) {
    return [...draft, ...addition];
  }

  const [firstNew, ...restNew] = addition;
  const separator = /\S$/.test(Node.string(last)) && /^\S/.test(Node.string(firstNew)) ? ' ' : '';
  const fusedLast: Descendant = {
    ...last,
    children: [...last.children, { text: separator + Node.string(firstNew) }],
  };
  return [...draft.slice(0, -1), fusedLast, ...restNew];
};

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
    // Append, don't replace: a draft already sitting in the atom is either the
    // saved composer content of an unmounted room or a share the composer
    // hasn't consumed yet — both must survive so consecutive shares (e.g.
    // several links in a row) accumulate into one message. The composer clears
    // the atom whenever it consumes it, so this never duplicates text that
    // already made it into the editor.
    const draftAtom = roomIdToMsgDraftAtomFamily(room.roomId);
    store.set(draftAtom, appendTextToDraft(store.get(draftAtom), share.text));
  }
};
