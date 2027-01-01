import { MouseEvent, RefObject, useMemo } from 'react';
import { useSetAtom } from 'jotai';
import { Editor, Transforms } from 'slate';
import { ReactEditor } from 'slate-react';
import { useAccount, useCommand } from '../../../../backend/hooks';
import type { EventItem, TimelineItem } from '../../../../backend/protocol.gen';
import { createMentionElement, endComposing, moveCursor } from '../../../components/editor';
import { isEditorLocked } from '../../../components/editor/lock';
import { usePushNotice } from '../../../hooks/useNotice';
import { useSteady } from '../../../hooks/useSteady';
import { useOpenPersonCard } from '../../../state/personCard';
import { roomIdToReplyDraftAtomFamily } from '../../../state/room/roomInputDrafts';
import { failureText } from '../../../utils/failureText';
import { wasCancelled } from '../../../utils/quietRetry';
import { replyDraftOf } from '../message/replyDraft';
import type { TimelineParams } from './shared';

/** How long the menu that Reply was pressed in may take to close on a phone. */
const MENU_CLOSES_MS = 100;

type RowPressesOptions = {
  params: TimelineParams;
  itemsRef: RefObject<ReadonlyArray<TimelineItem>>;
  editor: Editor;
  /** The draft of what is shown, the room or the thread. */
  viewDraftKey: string;
  /** There is a message box, and no edit has it. */
  offersReply: boolean;
  hasMessageBox: boolean;
  pinned: ReadonlySet<string>;
  /** What a person is called in the timeline. */
  nameOf: (userId: string) => string;
  onEdit: (item?: EventItem) => void;
  /** Whether the edit that is open was opened by nobody. */
  openedItselfRef: RefObject<boolean>;
};

/** What a press in a row does. The result stays the same object for good. */
export const useRowPresses = (options: RowPressesOptions) => {
  const { params, itemsRef, editor, viewDraftKey, offersReply, hasMessageBox } = options;
  const { pinned, nameOf, onEdit, openedItselfRef } = options;
  const { roomId } = params;
  const account = useAccount();
  const command = useCommand();
  const pushNotice = usePushNotice();
  const openPersonCard = useOpenPersonCard();
  const setReplyDraft = useSetAtom(roomIdToReplyDraftAtomFamily(viewDraftKey));

  const onRefused = (what: string) => (error: unknown) => {
    if (!wasCancelled(error)) pushNotice(failureText(what, error), 'error');
  };

  const onUserClick = useSteady((evt: MouseEvent<HTMLButtonElement>) => {
    evt.preventDefault();
    evt.stopPropagation();
    const { userId } = evt.currentTarget.dataset;
    if (userId) openPersonCard(roomId, userId, evt.currentTarget.getBoundingClientRect());
  });

  const onUsernameClick = useSteady((evt: MouseEvent<HTMLButtonElement>) => {
    evt.preventDefault();
    const { userId } = evt.currentTarget.dataset;
    if (!userId || !hasMessageBox || isEditorLocked(editor)) return;
    const name = nameOf(userId);
    const text = name.startsWith('@') ? name : `@${name}`;
    endComposing(editor);
    if (!editor.selection) Transforms.select(editor, Editor.end(editor, []));
    editor.insertNode(createMentionElement(userId, text, userId === account));
    ReactEditor.focus(editor);
    moveCursor(editor);
  });

  const onReply = useSteady((item: EventItem, startThread?: boolean) => {
    const draft = offersReply ? replyDraftOf(item, startThread) : undefined;
    if (!draft) return;
    setReplyDraft(draft);
    // Without its box on the page the editor takes no focus.
    window.setTimeout(() => ReactEditor.focus(editor), MENU_CLOSES_MS);
  });

  const onReactionToggle = useSteady(
    (itemId: string, key: string, shortcode?: string, source?: 'join') => {
      const item = itemsRef.current.find(({ id }) => id === itemId);
      const isOwn =
        item?.kind === 'event' &&
        item.reactions.some(
          (group) => group.key === key && group.senders.some(({ userId }) => userId === account)
        );
      command('timeline.react', {
        ...params,
        itemId,
        key,
        shortcode,
        ...(source === 'join' && { join: true }),
      }).catch(onRefused(isOwn ? 'Couldn’t remove your reaction' : 'Your reaction was not sent'));
    }
  );

  const onEditPress = useSteady((item?: EventItem) => {
    if (item) openedItselfRef.current = false;
    onEdit(item);
    if (!item) ReactEditor.focus(editor);
  });

  const onPinToggle = useSteady((eventId: string) => {
    const isPinned = pinned.has(eventId);
    command('room.setPinned', { roomId, eventId, pinned: !isPinned }).catch(
      onRefused(`The message was not ${isPinned ? 'unpinned' : 'pinned'}`)
    );
  });

  return useMemo(
    () => ({
      onUserClick,
      onUsernameClick,
      onReply,
      onReactionToggle,
      onEdit: onEditPress,
      onPinToggle,
    }),
    [onUserClick, onUsernameClick, onReply, onReactionToggle, onEditPress, onPinToggle]
  );
};
