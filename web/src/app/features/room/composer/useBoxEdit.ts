import { RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { isKeyHotkey } from 'is-hotkey';
import type { Descendant, Editor } from 'slate';
import { ReactEditor } from 'slate-react';
import { useCommand } from '../../../../backend/hooks';
import type { EventItem, Focus, JsonValue } from '../../../../backend/protocol.gen';
import { endComposing } from '../../../components/editor';
import { lockEditor } from '../../../components/editor/lock';
import { usePushNotice } from '../../../hooks/useNotice';
import { escapeTaken, takeEscape } from '../../../utils/escapeTaken';
import { belongsToComposing } from '../../../utils/keyboard';
import { useKeptEdit } from '../message/keptEdit';
import { EditAborted, getMessageEditInitialValue, saveMessageEdit } from '../message/messageEdit';
import { isCancelledEdit, useEditSave } from '../message/useEditSave';
import { isInLayer } from './layers';

type Save = {
  controller: AbortController;
  /** Says how it went, once the backend has it: nothing calls it off any more then. */
  settle?: (failed: boolean) => void;
};

type BoxEditOptions = {
  account: string;
  roomId: string;
  /** The timeline the message was picked from. */
  focus: Focus;
  showHidden: boolean;
  /** The message as it is now, while one is edited in the box. */
  item: EventItem | undefined;
  editor: Editor;
  draftId: string;
  isMarkdown: boolean;
  /** The room on the screen, its messages and the box: where Escape calls a save off. */
  zoneRef: RefObject<HTMLElement | null>;
  onDone: () => void;
};

/** The edit of a message in the message box: its text, its saving, and what is kept of it. */
export const useBoxEdit = ({
  account,
  roomId,
  focus,
  showHidden,
  item,
  editor,
  draftId,
  isMarkdown,
  zoneRef,
  onDone,
}: BoxEditOptions) => {
  const command = useCommand();
  const pushNotice = usePushNotice();
  const { save: sendEdit, cancel: cancelSend } = useEditSave();
  const running = useRef<Save>(undefined);
  const itemId = item?.id;
  /** The edit this is of: how far another one's save has come says nothing here. */
  const edit = JSON.stringify([draftId, itemId]);
  const [progress, setProgress] = useState<{ edit: string; isHandedOver: boolean }>();
  const step = progress?.edit === edit ? progress : undefined;

  /**
   * Whether the text gets the focus back as the save ends without having saved:
   * one that cannot be written in loses it. `ifFree` leaves it where the person
   * took it since.
   */
  const focusAfter = useRef<'always' | 'ifFree'>(undefined);
  const hadFocus = useRef(false);

  const callOff = useCallback(() => {
    const save = running.current;
    if (!save || save.settle) return;
    running.current = undefined;
    save.controller.abort();
    cancelSend();
    if (hadFocus.current) focusAfter.current = 'ifFree';
    setProgress(undefined);
  }, [cancelSend]);

  const { keptText, changed, taken, end, handOver } = useKeptEdit({
    account,
    draftId,
    item,
    editor,
    isMarkdown,
    onChangedElsewhere: callOff,
  });

  const latest = useRef({ item, onDone });
  useLayoutEffect(() => {
    latest.current = { item, onDone };
  });

  // Whoever goes on to something else calls the save off, or lets it go on alone.
  useEffect(
    () => () => {
      const isLeft = running.current !== undefined;
      callOff();
      // Whoever went elsewhere is not brought back to the text.
      if (isLeft) focusAfter.current = undefined;
      running.current = undefined;
      setProgress(undefined);
    },
    [edit, callOff]
  );

  // The text stays what is saved, whatever would write into it.
  const isSaving = step !== undefined;
  useLayoutEffect(() => (isSaving ? lockEditor(editor) : undefined), [isSaving, editor]);

  useEffect(() => {
    if (isSaving) return;
    const wanted = focusAfter.current;
    focusAfter.current = undefined;
    const active = document.activeElement;
    const isFree =
      !active || active === document.body || active === ReactEditor.toDOMNode(editor, editor);
    if (wanted === 'always' || (wanted && isFree)) ReactEditor.focus(editor);
  }, [isSaving, editor]);

  const text = useCallback(
    (): Descendant[] =>
      item ? keptText(item) ?? getMessageEditInitialValue(item, isMarkdown) : [],
    [item, keptText, isMarkdown]
  );

  const cancel = useCallback(() => {
    if (running.current?.settle) return;
    callOff();
    end();
    latest.current.onDone();
  }, [callOff, end]);

  // While it is saved the text gets no keys.
  const canCallOff = isSaving && !step?.isHandedOver;
  useEffect(() => {
    if (!canCallOff) return undefined;
    const onKeyDown = (evt: KeyboardEvent) => {
      const { target } = evt;
      if (!isKeyHotkey('escape', evt) || belongsToComposing(evt) || escapeTaken(evt)) return;
      const isHere =
        target === document.body || (target instanceof Node && zoneRef.current?.contains(target));
      if (!isHere || isInLayer(target)) return;
      takeEscape(evt);
      evt.preventDefault();
      evt.stopPropagation();
      if (evt.repeat) return;
      cancel();
      focusAfter.current = 'always';
    };
    // Behind the emoji board, which hears of it first, and ahead of the room.
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [canCallOff, cancel, zoneRef]);

  const save = useCallback(async () => {
    const edited = latest.current.item;
    if (!edited || running.current) return;
    endComposing(editor);
    const { children } = editor;
    const mine: Save = { controller: new AbortController() };
    hadFocus.current = ReactEditor.isFocused(editor);
    running.current = mine;
    setProgress({ edit, isHandedOver: false });
    const isMine = () => running.current === mine;
    const release = () => {
      running.current = undefined;
      setProgress(undefined);
    };

    try {
      const sent = await saveMessageEdit({
        ownUserId: account,
        item: edited,
        children,
        isMarkdown,
        signal: mine.controller.signal,
        fetchEvent: (eventId) => command('event.raw', { roomId, eventId }),
        onHandOver: () => {
          // One that is on its way takes its edit once it is sent, and can be stopped until then.
          if (!latest.current.item?.eventId) return;
          mine.settle = handOver();
          setProgress({ edit, isHandedOver: true });
        },
        sendEdit: ({ content, mentions }) =>
          sendEdit(
            {
              roomId,
              focus,
              showHidden,
              itemId: edited.id,
              content: content as JsonValue,
              mentions: mentions as JsonValue,
            },
            !edited.eventId
          ),
      });
      mine.settle?.(false);
      if (!isMine()) return;
      if (sent) taken(children);
      release();
      // What the person wrote since is not saved yet.
      if (editor.children !== children) return;
      end();
      latest.current.onDone();
    } catch (error) {
      mine.settle?.(true);
      if (isMine()) {
        if (hadFocus.current) focusAfter.current = 'ifFree';
        release();
      }
      if (error instanceof EditAborted || isCancelledEdit(error)) return;
      console.error('[RoomInput] Failed to save edit:', error);
      pushNotice('Failed to save edit', 'error');
    }
  }, [
    account,
    roomId,
    focus,
    showHidden,
    editor,
    edit,
    isMarkdown,
    command,
    sendEdit,
    handOver,
    taken,
    end,
    pushNotice,
  ]);

  return {
    text,
    changed,
    save,
    cancel,
    isSaving,
    /** Whether the edit can still be called off. */
    canCancel: !step?.isHandedOver,
  };
};
