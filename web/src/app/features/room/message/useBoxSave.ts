import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Descendant, Editor } from 'slate';
import { useCommand } from '../../../../backend/hooks';
import type { Edited, EventItem, Focus, JsonValue } from '../../../../backend/protocol.gen';
import { endComposing } from '../../../components/editor';
import { usePushNotice } from '../../../hooks/useNotice';
import { EditAborted, saveMessageEdit } from './messageEdit';
import { changesMessage, useKeptEdit } from './keptEdit';
import { isCancelledEdit, useEditSave } from './useEditSave';

/** How long a saved edit waits for its message to show it. */
const SHOWN_WITHIN_MS = 3000;

/**
 * - `asked`: saved by the user, and still to be stopped
 * - `handedOver`: nothing stops it anymore
 */
type SaveStep = 'asked' | 'handedOver' | undefined;

type Save = {
  controller: AbortController;
  /** What the box held when it was saved. */
  children: Descendant[];
  /** Tells `useKeptEdit` how it went, once it was handed over. */
  settle?: (failed: boolean) => void;
};

type BoxSaveOptions = {
  account: string;
  roomId: string;
  focus: Focus;
  showHidden: boolean;
  /** The message as it is now. */
  item: EventItem;
  editor: Editor;
  draftId: string;
  isMarkdown: boolean;
  /** The edit is over. */
  onDone: () => void;
};

/** Keeps the edit that is written in `editor`, saves it, and stops a save while that can be. */
export const useBoxSave = ({
  account,
  roomId,
  focus,
  showHidden,
  item,
  editor,
  draftId,
  isMarkdown,
  onDone,
}: BoxSaveOptions) => {
  const command = useCommand();
  const pushNotice = usePushNotice();
  const { save: sendEdit, cancel: cancelSend } = useEditSave();
  const running = useRef<Save>(undefined);
  const [step, setStep] = useState<SaveStep>();
  const [failed, setFailed] = useState(false);
  /** Saved, but its message does not show it yet. */
  const [unseen, setUnseen] = useState<Save>();

  /** The box is written in again. */
  const release = useCallback(() => {
    running.current = undefined;
    setStep(undefined);
    setUnseen(undefined);
  }, []);

  const stop = useCallback(() => {
    const save = running.current;
    // A save handed over goes on without the box.
    if (!save || save.settle) return;
    save.controller.abort();
    cancelSend();
    release();
  }, [cancelSend, release]);

  const { keptText, changed, taken, end, handOver } = useKeptEdit({
    account,
    draftId,
    item,
    editor,
    isMarkdown,
    onChangedElsewhere: stop,
  });

  const latest = useRef({ item, onDone });
  useLayoutEffect(() => {
    latest.current = { item, onDone };
  });

  const close = useCallback(() => {
    end();
    latest.current.onDone();
  }, [end]);

  const cancel = useCallback(() => {
    if (running.current?.settle) return;
    stop();
    close();
  }, [stop, close]);

  const finish = useCallback(
    (save: Save) => {
      if (running.current !== save) return;
      release();
      // The emoji board and the toolbar write in a box that takes no keys, too.
      if (editor.children === save.children) close();
    },
    [editor, release, close]
  );

  useEffect(() => {
    if (unseen && !changesMessage(account, item, unseen.children, isMarkdown)) finish(unseen);
  }, [unseen, account, item, isMarkdown, finish]);
  useEffect(() => {
    if (!unseen) return undefined;
    const timer = window.setTimeout(finish, SHOWN_WITHIN_MS, unseen);
    return () => window.clearTimeout(timer);
  }, [unseen, finish]);

  const save = useCallback(async () => {
    if (running.current) return;
    endComposing(editor);
    const { children } = editor;
    const { item: edited } = latest.current;
    const controller = new AbortController();
    const mine: Save = { controller, children };
    running.current = mine;
    setStep('asked');
    setFailed(false);

    let answer: Edited | undefined;
    try {
      const sent = await saveMessageEdit({
        ownUserId: account,
        item: edited,
        children,
        isMarkdown,
        signal: controller.signal,
        fetchEvent: (eventId) => command('event.raw', { roomId, eventId }),
        onHandOver: () => {
          // A message on its way takes its edit once it is sent; until then it can be stopped.
          if (!latest.current.item.eventId) return;
          mine.settle = handOver();
          setStep('handedOver');
        },
        sendEdit: async ({ content, mentions }) => {
          answer = await sendEdit(
            {
              roomId,
              focus,
              showHidden,
              itemId: edited.id,
              content: content as JsonValue,
              mentions: mentions as JsonValue,
            },
            !latest.current.item.eventId
          );
        },
      });
      mine.settle?.(false);
      if (running.current !== mine) return;
      if (sent) taken(children);
      if (sent && !answer?.eventId) setUnseen(mine);
      else finish(mine);
    } catch (error) {
      mine.settle?.(true);
      if (error instanceof EditAborted || isCancelledEdit(error)) {
        if (running.current === mine) release();
        return;
      }
      console.error('[MessageEditor] Failed to save edit:', error);
      if (running.current === mine) {
        release();
        setFailed(true);
      } else if (mine.settle) pushNotice('Failed to save edit', 'error');
    }
  }, [
    account,
    roomId,
    focus,
    showHidden,
    editor,
    isMarkdown,
    command,
    sendEdit,
    handOver,
    taken,
    finish,
    release,
    pushNotice,
  ]);

  // Left with a save under way: one that can be stopped is, the words are kept.
  useEffect(
    () => () => {
      const left = running.current;
      running.current = undefined;
      if (left && !left.settle) left.controller.abort();
    },
    []
  );

  return { keptText, changed, save, cancel, step, failed };
};
