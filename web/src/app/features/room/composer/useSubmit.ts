import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef } from 'react';
import { useStore } from 'jotai';
import type { Editor } from 'slate';
import { holdsBack } from '../../../components/upload-card/fileLines';
import {
  roomIdToHandedFilesAtomFamily,
  roomIdToUploadItemsAtomFamily,
} from '../../../state/room/roomInputDrafts';
import { isInstallingUpdate } from '../../../utils/desktop';
import { endComposing } from '../../../components/editor';
import { wordsIn } from './boxText';
import { awaitsFiles, filesOnTheWay, waitingSendAtomFamily, type WaitingSend } from './readFiles';
import type { Writing } from './useWriting';

type SubmitOptions = {
  editor: Editor;
  draftId: string;
  writing: Writing;
  /** What a file may have at most. */
  limit: number | undefined;
  /** Whether files are still on their way to the board. */
  isReading: boolean;
  /** The message that waits for them. */
  waitingSend: WaitingSend | undefined;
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
  isReading,
  waitingSend,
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
      const hasFiles =
        store.get(roomIdToHandedFilesAtomFamily(draftId)).length > 0 ||
        filesOnTheWay(store, draftId);
      early.current =
        words.length > 0 || hasFiles ? { draftId, words: JSON.stringify(words) } : undefined;
      return;
    }
    if (isEditing) {
      onSaveEdit();
      return;
    }
    if (awaitsFiles(store, draftId)) {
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
    if (!awaitsFiles(store, draftId)) {
      store.set(waitingSendAtomFamily(draftId), undefined);
    }
    return () => {
      early.current = undefined;
    };
  }, [draftId, store]);

  const goWhenRead = useEffectEvent(() => {
    const waitingAtom = waitingSendAtomFamily(draftId);
    const waiting = store.get(waitingAtom);
    if (!waiting || awaitsFiles(store, draftId)) return;
    // Some that were handed to the place are only taken in after this.
    if (store.get(roomIdToHandedFilesAtomFamily(draftId)).length > 0) return;
    store.set(waitingAtom, undefined);
    if (waiting.gotFile && !isEditing && JSON.stringify(wordsIn(editor)) === waiting.words) {
      submit();
    }
  });
  useEffect(() => {
    if (waitingSend && !isReading) goWhenRead();
  }, [waitingSend, isReading]);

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
