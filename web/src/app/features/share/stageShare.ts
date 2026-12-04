import { Descendant, Element, Node } from 'slate';
import { createStore } from 'jotai';
import { safeFile } from '../../utils/mimeTypes';
import {
  draftKey,
  roomIdToMsgDraftAtomFamily,
  roomIdToUploadItemsAtomFamily,
  TUploadItem,
} from '../../state/room/roomInputDrafts';
import { BlockType } from '../../components/editor/types';

type JotaiStore = ReturnType<typeof createStore>;

export type PendingShare = {
  files: File[];
  text?: string;
  /** Native enqueue time (epoch ms); used to expire abandoned shares. */
  receivedAt?: number;
};

// Mirrors RoomInput.handleFiles: wrap each File in a TUploadItem so it lands
// in the room's normal upload board. In an encrypted room the backend
// encrypts the file when it uploads it.
const buildUploadItems = (files: File[]): TUploadItem[] =>
  files.map(safeFile).map((f) => ({
    id: window.crypto.randomUUID(),
    file: f,
    originalFile: f,
    encInfo: undefined,
    metadata: { markedAsSpoiler: false },
    animatedThumbnail: { status: 'idle' },
  }));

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
 * atoms for the account and room, even before navigating there.
 */
export const stageShareToRoom = (
  store: JotaiStore,
  account: string,
  roomId: string,
  share: PendingShare,
  signIn?: string
): void => {
  const key = draftKey(account, roomId, undefined, signIn);
  if (share.files.length > 0) {
    const items = buildUploadItems(share.files);
    store.set(roomIdToUploadItemsAtomFamily(key), { type: 'PUT', item: items });
  }
  if (share.text) {
    // Append, don't replace: a draft already sitting in the atom is either the
    // saved composer content of an unmounted room or a share the composer
    // hasn't consumed yet — both must survive so consecutive shares (e.g.
    // several links in a row) accumulate into one message. The composer clears
    // the atom whenever it consumes it, so this never duplicates text that
    // already made it into the editor.
    const draftAtom = roomIdToMsgDraftAtomFamily(key);
    store.set(draftAtom, appendTextToDraft(store.get(draftAtom), share.text));
  }
};
