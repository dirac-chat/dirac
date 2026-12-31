import { RefObject, useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { useLocation } from 'react-router-dom';
import type { Editor } from 'slate';
import { ReactEditor } from 'slate-react';
import type { EventItem } from '../../../../backend/protocol.gen';
import { useRoomThreadNavigation } from '../../../hooks/router/useRoomThreadNavigation';
import { useSteady } from '../../../hooks/useSteady';
import { onceStaying } from '../../../state/leftRoom';
import { asksIntoThread, threadRootOf } from '../intoThread';

type LinkedThreadOptions = {
  editor: Editor;
  viewRef: RefObject<HTMLElement | null>;
  eventId: string | undefined;
  threadId: string | undefined;
  /** The edit that was put into the message box without being asked for. */
  unaskedEditId: string | undefined;
};

/**
 * Opens the message that the address names in its thread, where the address
 * asks for that. The result is told of the message as soon as it is read. It
 * is another one for each address that asks: the same message can be opened a
 * second time, and is told of again then.
 */
export const useLinkedThread = ({
  editor,
  viewRef,
  eventId,
  threadId,
  unaskedEditId,
}: LinkedThreadOptions): ((item: EventItem) => void) => {
  const { key, state } = useLocation();
  const { replaceThread } = useRoomThreadNavigation();

  // What the message box held as this address was opened: another text was written since.
  const openedWith = useRef(editor.children);
  useLayoutEffect(() => {
    openedWith.current = editor.children;
  }, [key, editor, unaskedEditId]);
  const isWritten = () => openedWith.current !== editor.children || ReactEditor.isComposing(editor);

  /** The opening that was decided on: a thread that starts later moves nobody. */
  const decided = useRef<string>(undefined);
  const newestKey = useRef(key);
  useLayoutEffect(() => {
    newestKey.current = key;
  }, [key]);
  const forget = useRef<() => void>(undefined);
  useEffect(() => () => forget.current?.(), [key]);

  const asks = asksIntoThread(state);
  const open = useSteady((item: EventItem) => {
    if (!asks || threadId || item.eventId !== eventId) return;
    if (decided.current === key) return;
    decided.current = key;
    const root = threadRootOf(item);
    if (!root) return;
    // Once this drawing is done, and still before it is painted.
    queueMicrotask(() => {
      forget.current = onceStaying(viewRef.current, () => {
        if (newestKey.current !== key || isWritten()) return;
        replaceThread(root, { replace: true, flushSync: true });
      });
    });
  });
  const asking = asks ? key : undefined;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useCallback((item: EventItem) => open(item), [open, asking]);
};
