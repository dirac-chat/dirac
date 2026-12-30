import { MouseEventHandler, RefObject, useCallback, useMemo } from 'react';
import { ReactEditor } from 'slate-react';
import { Editor } from 'slate';
import { useSetAtom } from 'jotai';
import { mobileOrTablet } from '../../../utils/user-agent';
import { replyDraftOf } from '../message/replyDraft';
import { createMentionElement, moveCursor } from '../../../components/editor';
import { isEditorLocked } from '../../../components/editor/lock';
import { roomIdToReplyDraftAtomFamily } from '../../../state/room/roomInputDrafts';
import { useOpenPersonCard } from '../../../state/personCard';
import { EventItem, RoomDetails, RoomSummary, UserRef } from '../../../../backend/protocol.gen';
import { useCommand } from '../../../../backend/hooks';
import { usePushNotice } from '../../../hooks/useNotice';
import { failureText } from '../../../utils/failureText';
import { wasCancelled } from '../../../utils/quietRetry';
import { TimelineParams } from './shared';

type Props = {
  account: string;
  command: ReturnType<typeof useCommand>;
  pushNotice: ReturnType<typeof usePushNotice>;
  params: TimelineParams;
  room: RoomSummary;
  details: RoomDetails;
  canMessage: boolean;
  /** Of the draft that a reply picked here goes to. */
  viewDraftKey: string;
  editor: Editor;
  editId?: string;
  onEdit: (item?: EventItem, byItself?: boolean) => void;
  /** Whether the edit that is open opened by itself. */
  openedItselfRef: RefObject<boolean>;
  findItem: (predicate: (item: EventItem) => boolean) => EventItem | undefined;
  nameOf: (userId: string, profile?: UserRef) => string;
};

/** What a row's buttons, names and pictures do. */
export const useRowActions = (props: Props) => {
  const { account, command, pushNotice, params, room, details, canMessage, viewDraftKey } = props;
  const { editor, editId, onEdit, openedItselfRef, findItem, nameOf } = props;
  const { roomId } = params;
  const openPersonCard = useOpenPersonCard();
  const setReplyDraft = useSetAtom(roomIdToReplyDraftAtomFamily(viewDraftKey));

  const handleUserClick: MouseEventHandler<HTMLButtonElement> = useCallback(
    (evt) => {
      evt.preventDefault();
      evt.stopPropagation();
      const userId = evt.currentTarget.getAttribute('data-user-id');
      if (!userId) return;
      openPersonCard(roomId, userId, evt.currentTarget.getBoundingClientRect());
    },
    [roomId, openPersonCard]
  );

  const handleUsernameClick: MouseEventHandler<HTMLButtonElement> = useCallback(
    (evt) => {
      evt.preventDefault();
      const userId = evt.currentTarget.getAttribute('data-user-id');
      // Not into an edit being saved.
      if (!userId || isEditorLocked(editor)) return;
      const name = nameOf(userId);
      editor.insertNode(
        createMentionElement(userId, name.startsWith('@') ? name : `@${name}`, userId === account)
      );
      ReactEditor.focus(editor);
      moveCursor(editor);
    },
    [account, nameOf, editor]
  );

  // As in v1.9.3, a reply goes into the thread of the message it answers, or,
  // with `startThread` ("Reply in thread"), into the thread that starts at it.
  const handleReply = useCallback(
    (item: EventItem, startThread?: boolean) => {
      if (editId && mobileOrTablet()) return;
      const reply = replyDraftOf(item, startThread);
      if (!reply) return;
      setReplyDraft(reply);
      setTimeout(() => ReactEditor.focus(editor), 100);
    },
    [setReplyDraft, editor, editId]
  );

  const offersReply = canMessage && !room.tombstoned && !(editId && mobileOrTablet());

  const handleReactionToggle = useCallback(
    (itemId: string, key: string, shortcode?: string, source?: 'join') => {
      // Joining a reaction someone else gave counts for less among the emoji
      // the user uses most than choosing one.
      const join = source === 'join' || undefined;
      const given = findItem((item) => item.id === itemId)
        ?.reactions.find((reaction) => reaction.key === key)
        ?.senders.some(({ userId }) => userId === account);
      command('timeline.react', { ...params, itemId, key, shortcode, join }).catch((error) => {
        if (wasCancelled(error)) return;
        console.error('[RoomTimeline] Failed to react:', error);
        const what = given ? 'Couldn’t remove your reaction' : 'Your reaction was not sent';
        pushNotice(failureText(what, error), 'error');
      });
    },
    [command, params, findItem, account, pushNotice]
  );

  const handleEdit = useCallback(
    (item?: EventItem) => {
      openedItselfRef.current = false;
      onEdit(item);
      if (!item) ReactEditor.focus(editor);
    },
    [editor, onEdit, openedItselfRef]
  );

  const pinnedIds = details.pinnedEventIds;
  const pinned = useMemo(() => new Set(pinnedIds), [pinnedIds]);
  const handlePinToggle = useCallback(
    (targetId: string) => {
      const pin = !pinnedIds.includes(targetId);
      command('room.setPinned', { roomId, eventId: targetId, pinned: pin }).catch((error) => {
        console.error('[RoomTimeline] Failed to change the pinned messages:', error);
        if (wasCancelled(error)) return;
        const what = pin ? 'The message was not pinned' : 'The message was not unpinned';
        pushNotice(failureText(what, error), 'error');
      });
    },
    [command, roomId, pinnedIds, pushNotice]
  );

  return {
    handleUserClick,
    handleUsernameClick,
    handleReply,
    offersReply,
    handleReactionToggle,
    handleEdit,
    pinned,
    handlePinToggle,
  };
};
