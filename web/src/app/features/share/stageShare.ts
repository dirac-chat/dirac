import { Descendant, Element, Node } from 'slate';
import { createStore } from 'jotai';
import {
  draftKey,
  refreshWordsAtom,
  roomIdToHandedFilesAtomFamily,
  roomIdToMsgDraftAtomFamily,
} from '../../state/room/roomInputDrafts';
import { BlockType } from '../../components/editor/types';

type JotaiStore = ReturnType<typeof createStore>;

export type PendingShare = {
  files: File[];
  text?: string;
  /** Native enqueue time (epoch ms); used to expire abandoned shares. */
  receivedAt?: number;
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
 * Drop a received share into a target room's composer: shared files are
 * handed to the composer, which takes them in as it does files picked there
 * (a HEIC becomes a JPEG, a picture loses its location) onto the room's
 * upload board; shared text becomes the message draft. Nothing is sent: the
 * user reviews and hits send. Works on any account's and room's atoms, even
 * before the room is open.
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
    const handed = roomIdToHandedFilesAtomFamily(key);
    store.set(handed, [...store.get(handed), ...share.files]);
  }
  if (share.text) {
    // Append, don't replace: a draft already sitting in the atom is either the
    // saved composer content of an unmounted room or a share the composer
    // hasn't consumed yet — both must survive so consecutive shares (e.g.
    // several links in a row) accumulate into one message. The composer clears
    // the atom whenever it consumes it, so this never duplicates text that
    // already made it into the editor.
    const draftAtom = roomIdToMsgDraftAtomFamily(key);
    store.set(refreshWordsAtom, key);
    store.set(draftAtom, appendTextToDraft(store.get(draftAtom), share.text));
  }
};
