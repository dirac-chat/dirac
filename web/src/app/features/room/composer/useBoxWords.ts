import {
  useCallback,
  useEffect,
  useInsertionEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { useSetAtom, useStore } from 'jotai';
import type { Descendant, Editor } from 'slate';
import { isBoxEmpty, resetEditor } from '../../../components/editor';
import { resetEditorHistory } from '../../../components/editor/utils';
import { pageMayEndUnheard } from '../../../host/ways';
import {
  boxInUseAtomFamily,
  draftKeyNow,
  keepLastMsgDraft,
  keepLiveMsgDraft,
  lastMsgDraft,
  refreshDraftsAtom,
  refreshWordsAtom,
  roomIdToMsgDraftAtomFamily,
  waitingWords,
} from '../../../state/room/roomInputDrafts';
import { onUpdateReload } from '../../../state/updateCarry';
import { messageBoxOpened } from '../message/keptEdit';
import { addToBox, copyOf, fillBox, sameText, wordsIn } from './boxText';

/** How long after the last change the words are written down where the page may end unheard. */
const LIVE_WORDS_MS = 100;

const NOTHING: Descendant[] = [];

type BoxWordsOptions = {
  editor: Editor;
  /** The place that is open. */
  draftId: string;
  /** What names the edit the box holds, while it holds one instead of the place's words. */
  editId: string | undefined;
  /** The text of that edit. */
  editText: () => Descendant[];
};

/**
 * Has the message box hold the words of the place that is open, or of the edit
 * that is made in it. A place's words are in the box while it is open, and
 * otherwise in its draft: there they wait for an edit to end as well.
 */
export const useBoxWords = ({ editor, draftId, editId, editText }: BoxWordsOptions) => {
  const store = useStore();
  const wordsAtom = roomIdToMsgDraftAtomFamily(draftId);
  const setInUse = useSetAtom(boxInUseAtomFamily(draftId));
  const latest = useRef(editText);
  /** What the app itself put into the box last: nobody wrote it. */
  const filled = useRef<Descendant[]>(undefined);
  const timer = useRef<number>(undefined);
  /** Whether the box holds the words of its place, and not an edit. */
  const holdsWords = editId === undefined;

  // The first look at the box has them already.
  const [initial] = useState((): Descendant[] | undefined => {
    const text = holdsWords ? waitingWords(store, draftId) : editText();
    return text.length > 0 ? copyOf(text) : undefined;
  });

  useLayoutEffect(() => {
    latest.current = editText;
  });
  // The timeline beside the box asks as it is shown whether something was
  // written since: before the words are looked at below.
  useInsertionEffect(() => messageBoxOpened(editor), [editor]);

  const fill = useCallback(
    (text: Descendant[]) => {
      fillBox(editor, text);
      filled.current = editor.children;
    },
    [editor]
  );

  // Without words there is nothing of this box there: what is belongs to another tab.
  const writeDown = useCallback(() => {
    const text = wordsIn(editor);
    if (text.length > 0) keepLiveMsgDraft(draftId, text);
  }, [draftId, editor]);

  useLayoutEffect(() => {
    // Another tab may have left something here since, or sent it.
    store.set(refreshDraftsAtom, draftId);
    if (editId !== undefined) {
      fill(latest.current());
      setInUse(true);
      return () => {
        setInUse(false);
        resetEditor(editor);
        resetEditorHistory(editor);
      };
    }

    const take = () => {
      const words = store.get(wordsAtom);
      if (words.length === 0) return false;
      store.set(wordsAtom, NOTHING);
      addToBox(editor, words);
      filled.current = editor.children;
      setInUse(!isBoxEmpty(editor));
      // Taken, they are out of the storage as well, and the page may end before a key.
      if (pageMayEndUnheard()) writeDown();
      return true;
    };
    const waiting = store.get(wordsAtom);
    fill(waiting);
    if (waiting.length > 0) {
      store.set(wordsAtom, NOTHING);
      if (pageMayEndUnheard()) writeDown();
    }
    setInUse(!isBoxEmpty(editor));
    messageBoxOpened(editor);
    // Whoever writes words into the draft from now on hands them in here.
    const stopTaking = store.sub(wordsAtom, take);

    const stopCarry = onUpdateReload(() => {
      const text = wordsIn(editor);
      return text.length > 0 ? { draft: { key: draftId, text } } : undefined;
    });
    const onPageHide = () => {
      const text = wordsIn(editor);
      if (text.length > 0) keepLastMsgDraft(draftId, text);
    };
    const onPageShow = ({ persisted }: PageTransitionEvent) => {
      if (!persisted) return;
      // The page came back as it was, with the words in the box, but it may
      // not have been the only one meanwhile.
      const kept = lastMsgDraft(draftId);
      if (kept && !sameText(kept, wordsIn(editor))) {
        fill(kept);
        setInUse(!isBoxEmpty(editor));
      }
      if (pageMayEndUnheard()) writeDown();
      else keepLiveMsgDraft(draftId, NOTHING);
    };
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', onPageShow);
    return () => {
      stopTaking();
      stopCarry();
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pageshow', onPageShow);
      window.clearTimeout(timer.current);
      setInUse(false);
      const key = draftKeyNow(draftId);
      const kept = roomIdToMsgDraftAtomFamily(key);
      // Its sign-in ended, and the draft with it.
      if (key !== draftId || kept === wordsAtom) {
        store.set(refreshWordsAtom, key);
        store.set(kept, [...store.get(kept), ...wordsIn(editor)]);
      }
      resetEditor(editor);
      resetEditorHistory(editor);
    };
  }, [editId, draftId, editor, store, wordsAtom, setInUse, fill, writeDown]);

  /** The text in the box changed, by whatever means. Says whether the person did it. */
  const changed = useCallback((): boolean => {
    if (!holdsWords) return filled.current !== editor.children;
    const isEmpty = isBoxEmpty(editor);
    setInUse(!isEmpty);
    if (pageMayEndUnheard()) {
      window.clearTimeout(timer.current);
      // What was sent is not to be found in the box again.
      if (isEmpty) keepLiveMsgDraft(draftId, NOTHING);
      else timer.current = window.setTimeout(writeDown, LIVE_WORDS_MS);
    }
    return filled.current !== editor.children;
  }, [holdsWords, editor, draftId, setInUse, writeDown]);

  /** Empties the box: what was in it is sent. */
  const empty = useCallback(() => {
    fill(NOTHING);
    changed();
  }, [fill, changed]);

  /** Whether there are words in the box that the person wrote just now. */
  const isWritten = useCallback(
    () => filled.current !== editor.children && !isBoxEmpty(editor),
    [editor]
  );

  useEffect(() => () => window.clearTimeout(timer.current), []);

  return { initial, changed, empty, isWritten };
};
