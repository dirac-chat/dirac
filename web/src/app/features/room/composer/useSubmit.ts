import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef } from 'react';
import { useStore } from 'jotai';
import type { Editor } from 'slate';
import { holdsBack } from '../../../components/upload-card/fileLines';
import {
  filesBeingReadAtomFamily,
  roomIdToHandedFilesAtomFamily,
  roomIdToUploadItemsAtomFamily,
} from '../../../state/room/roomInputDrafts';
import { isInstallingUpdate } from '../../../utils/desktop';
import { endComposing } from '../../../components/editor';
import { wordsIn } from './boxText';
import { waitingSendAtomFamily } from './readFiles';
import type { Writing } from './useWriting';

type SubmitOptions = {
  editor: Editor;
  draftId: string;
  writing: Writing;
  /** What a file may have at most. */
  limit: number | undefined;
  /** How many files are still being read for the place. */
  readingCount: number;
  isEditing: boolean;
  onSaveEdit: () => void;
  /** Shows why the files on the board cannot go yet. */
  onHeldBack: () => void;
  onSend: () => void;
};

/**
 * What Enter and both Send buttons do. A message that cannot go yet, because
 * its room is still opening or its files are being read, goes by itself as
 * soon as it can: unless the person wrote on or left meanwhile.
 */
export const useSubmit = ({
  editor,
  draftId,
  writing,
  limit,
  readingCount,
  isEditing,
  onSaveEdit,
  onHeldBack,
  onSend,
}: SubmitOptions) => {
  const store = useStore();
  /** What was sent before the room was known to take it. */
  const early = useRef<{ draftId: string; words: string }>(undefined);

  const submit = useCallback(() => {
    if (isInstallingUpdate() || writing === 'drafts') return;
    endComposing(editor);
    if (writing === 'opening') {
      const words = wordsIn(editor);
      const hasFiles = store.get(roomIdToHandedFilesAtomFamily(draftId)).length > 0;
      early.current =
        words.length > 0 || hasFiles ? { draftId, words: JSON.stringify(words) } : undefined;
      return;
    }
    if (isEditing) {
      onSaveEdit();
      return;
    }
    if (store.get(filesBeingReadAtomFamily(draftId)).length > 0) {
      const words = JSON.stringify(wordsIn(editor));
      store.set(waitingSendAtomFamily(draftId), (now) => ({
        words,
        gotFile: now?.gotFile ?? false,
      }));
      onHeldBack();
      return;
    }
    const items = store.get(roomIdToUploadItemsAtomFamily(draftId));
    if (items.some((item) => holdsBack(item, limit))) {
      onHeldBack();
      return;
    }
    onSend();
  }, [writing, editor, store, draftId, isEditing, onSaveEdit, onHeldBack, limit, onSend]);

  // Files that were all read while the person was elsewhere send nothing as they come back.
  useLayoutEffect(() => {
    if (store.get(filesBeingReadAtomFamily(draftId)).length === 0) {
      store.set(waitingSendAtomFamily(draftId), undefined);
    }
    return () => {
      early.current = undefined;
    };
  }, [draftId, store]);

  const goWhenRead = useEffectEvent(() => {
    const waitingAtom = waitingSendAtomFamily(draftId);
    const waiting = store.get(waitingAtom);
    if (!waiting) return;
    store.set(waitingAtom, undefined);
    if (waiting.gotFile && !isEditing && JSON.stringify(wordsIn(editor)) === waiting.words) {
      submit();
    }
  });
  useEffect(() => {
    if (readingCount === 0) goWhenRead();
  }, [readingCount]);

  const goWhenOpen = useEffectEvent(() => {
    const sent = early.current;
    early.current = undefined;
    if (sent?.draftId === draftId && JSON.stringify(wordsIn(editor)) === sent.words) submit();
  });
  useEffect(() => {
    if (writing === 'allowed') goWhenOpen();
  }, [writing]);

  return submit;
};
