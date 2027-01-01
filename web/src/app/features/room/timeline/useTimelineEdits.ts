import { RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Editor } from 'slate';
import { useAtomValue, useStore } from 'jotai';
import { mobileOrTablet } from '../../../utils/user-agent';
import { overlayOpen } from '../../../utils/dom';
import { useEditNewestOnUp } from '../editNewestOnUp';
import {
  type IEditDraft,
  roomIdToEditDraftsAtomFamily,
  roomIdToMsgDraftAtomFamily,
} from '../../../state/room/roomInputDrafts';
import {
  caretIsOfEdit,
  CHANGED_MEANWHILE,
  changesMessage,
  focusOpenEdit,
  messageBoxOpened,
  forgetEdit,
  messageOfEdit,
  renameEdit,
  wordsToMessageBox,
  writtenSinceOpened,
} from '../message/keptEdit';
import { canEditMessage, editedTextOf } from '../message/messageEdit';
import { EventItem, RoomSummary, TimelineItem } from '../../../../backend/protocol.gen';
import { useStreamStatus } from '../../../../backend/hooks';
import { RoomVisit, TimelineRow } from '../timelineRows';
import { usePushNotice } from '../../../hooks/useNotice';
import { NoticeStatus } from '../../../state/notices';
import { TimelineParams } from './shared';
import { TimelineWindow } from './useRowWindow';
import { TimelineView } from './useViewPlace';

/** Whether one writes in the message box now: it is the element with the focus itself. */
const messageBoxHasFocus = (): boolean =>
  document.activeElement?.getAttribute('data-editable-name') === 'RoomInput';

type NewestEditProps = {
  editor: Editor;
  onEdit: (item?: EventItem, byItself?: boolean) => void;
  itemsRef: RefObject<ReadonlyArray<TimelineItem>>;
  searching: boolean;
};
export const useNewestEdit = ({ editor, onEdit, itemsRef, searching }: NewestEditProps) => {
  // Editing the newest own message with the up arrow, once the messages are on screen.
  const currentItems = useCallback(
    () => (searching ? [] : itemsRef.current),
    [searching, itemsRef]
  );
  const openedItselfRef = useRef(false);
  const handleEditNewest = useCallback(
    (item: EventItem) => {
      if (focusOpenEdit()) return;
      openedItselfRef.current = false;
      onEdit(item);
    },
    [onEdit]
  );
  useEditNewestOnUp(editor, currentItems, handleEditNewest);

  return { openedItselfRef };
};

type KeptEditProps = {
  account: string;
  pushNotice: ReturnType<typeof usePushNotice>;
  room: RoomSummary;
  params: TimelineParams;
  items: ReadonlyArray<TimelineItem>;
  allRows: TimelineRow[];
  status: ReturnType<typeof useStreamStatus>;
  visit: RoomVisit;
  inThread: boolean;
  focusedEventId?: string;
  eventId?: string;
  canMessage: boolean;
  isMarkdown: boolean;
  viewDraftKey: string;
  editor: Editor;
  editId?: string;
  onEdit: (item?: EventItem, byItself?: boolean) => void;
  onEditWaits: (draftId: string | undefined) => void;
  openedItselfRef: RefObject<boolean>;
  showEvent: (eventId: string) => void;
  itemsRef: RefObject<ReadonlyArray<TimelineItem>>;
  win: TimelineWindow;
  viewPlace: TimelineView;
};
/** Shows the message being edited, and goes on with an edit that was left open. */
export const useKeptEdit = (props: KeptEditProps) => {
  const { account, pushNotice, room, params, items, allRows, status, visit, inThread } = props;
  const { focusedEventId, eventId, canMessage, isMarkdown, viewDraftKey, editor, editId } = props;
  const { onEdit, onEditWaits, openedItselfRef, showEvent, itemsRef, win, viewPlace } = props;
  const { rows, showRowsAround } = win;
  const { contentRef } = viewPlace;

  // The message being edited comes into view, its rows mounted first if the
  // window was elsewhere.
  const editShownRef = useRef<string>(undefined);
  const quietEditRef = useRef<string>(undefined);
  useEffect(() => {
    if (!editId) {
      editShownRef.current = undefined;
      return;
    }
    if (editShownRef.current === editId) return;
    const element = contentRef.current?.querySelector<HTMLElement>(
      `[data-item-id="${CSS.escape(editId)}"]`
    );
    // One opened again in a view that shows another event is not gone to.
    if (quietEditRef.current === editId) {
      editShownRef.current = editId;
      return;
    }
    if (element) {
      editShownRef.current = editId;
      element.scrollIntoView({ block: 'nearest' });
      return;
    }
    const index = allRows.findIndex(
      (row) => row.item.id === editId || !!row.images?.some((image) => image.id === editId)
    );
    if (index < 0) {
      editShownRef.current = editId;
      return;
    }
    showRowsAround(index);
  }, [editId, rows, allRows, showRowsAround, contentRef]);

  // An edit left open. It opens by itself only as its view is first drawn,
  // before a key can reach the page, and not if anything was written there
  // meanwhile. Otherwise it waits, and a line at the message box offers to go
  // on with it: no letter changes the message it goes to between two others.
  const store = useStore();
  const editDraftsAtom = roomIdToEditDraftsAtomFamily(viewDraftKey);
  const editDrafts = useAtomValue(editDraftsAtom);
  const hasMessageBox = canMessage && !room.tombstoned;
  /** The edit that was open ended with its message, and the user has not been told. */
  const deletedUntoldRef = useRef(false);
  const drawnRef = useRef<{ params: typeof params; eventId?: string }>(undefined);
  const [editWaits, setEditWaits] = useState(false);
  const openKeptEdit = useCallback(
    (kept: IEditDraft, item: EventItem, byItself: boolean) => {
      renameEdit(store, viewDraftKey, kept, item);
      if (kept.before !== editedTextOf(item)) {
        pushNotice(CHANGED_MEANWHILE);
      }
      quietEditRef.current = byItself && eventId ? item.id : undefined;
      openedItselfRef.current = byItself;
      onEdit(item, byItself);
    },
    [store, viewDraftKey, eventId, onEdit, pushNotice, openedItselfRef]
  );
  /** The edit cannot go on: its words are the user's to use otherwise. */
  const giveUpEdit = useCallback(
    (kept: IEditDraft, why: string, noticeStatus?: NoticeStatus) => {
      forgetEdit(store, viewDraftKey, kept);
      const textAtom = roomIdToMsgDraftAtomFamily(viewDraftKey);
      let told = why;
      if (wordsToMessageBox(store, textAtom, editor, kept.text)) {
        told += hasMessageBox
          ? ' Your text is now in the message box.'
          : ' Your text is in your draft.';
      }
      pushNotice(told, noticeStatus);
    },
    [store, viewDraftKey, editor, hasMessageBox, pushNotice]
  );
  useLayoutEffect(() => {
    if (status !== 'ready') return;
    // Another address closes the edit, also where the messages stay the same.
    const drawn = drawnRef.current;
    const firstDrawn = drawn?.params !== params || drawn.eventId !== eventId;
    drawnRef.current = { params, eventId };
    setEditWaits(false);
    // The editor of the view before this one has kept its words just now.
    const [keptEdit] = store.get(editDraftsAtom).slice(-1);
    if (editId || !keptEdit) return;
    const giveUp = (why: string) => giveUpEdit(keptEdit, why);
    // The line is there unless the edit opens.
    setEditWaits(true);
    const asked =
      !!keptEdit.eventId &&
      visit.soughtEdit === keptEdit.eventId &&
      (inThread || focusedEventId === keptEdit.eventId);
    const written = writtenSinceOpened(editor);
    const item = messageOfEdit(keptEdit, items);
    if (!item) {
      if (!inThread && !eventId && (!keptEdit.eventId || focusedEventId === keptEdit.eventId)) {
        giveUp('You can’t edit this message anymore.');
      }
      return;
    }
    if (item.body.t === 'redacted') {
      deletedUntoldRef.current = false;
      giveUp('The message was deleted.');
      return;
    }
    // On a phone the message box is where a message is edited.
    if (!canEditMessage(item) || (mobileOrTablet() && !hasMessageBox)) {
      giveUp('You can’t edit this message anymore.');
      return;
    }
    // The message says it already: saved in another way meanwhile.
    if (!changesMessage(account, item, keptEdit.text, isMarkdown)) {
      forgetEdit(store, viewDraftKey, keptEdit);
      return;
    }
    if (asked) {
      // eslint-disable-next-line no-param-reassign
      visit.soughtEdit = undefined;
      // Written since it was asked for: the box keeps the keys.
      if (!written) openKeptEdit(keptEdit, item, false);
      else if (!mobileOrTablet()) openKeptEdit(keptEdit, item, true);
      return;
    }
    const inUse = written || (mobileOrTablet() && (messageBoxHasFocus() || overlayOpen()));
    // Without a message box there is nothing else to write in, and no line.
    if (!hasMessageBox || (firstDrawn && !inUse)) openKeptEdit(keptEdit, item, true);
  }, [
    account,
    editId,
    editor,
    eventId,
    focusedEventId,
    hasMessageBox,
    inThread,
    isMarkdown,
    items,
    editDrafts,
    editDraftsAtom,
    giveUpEdit,
    openKeptEdit,
    params,
    status,
    store,
    viewDraftKey,
    visit,
  ]);
  useLayoutEffect(() => {
    onEditWaits(editWaits && !editId ? viewDraftKey : undefined);
    return () => onEditWaits(undefined);
  }, [editId, editWaits, viewDraftKey, onEditWaits]);
  const continueEdit = useCallback(() => {
    const [keptEdit] = store.get(editDraftsAtom).slice(-1);
    if (!keptEdit) return;
    const item = messageOfEdit(keptEdit, itemsRef.current);
    if (item) {
      openKeptEdit(keptEdit, item, false);
    } else if (keptEdit.eventId) {
      // eslint-disable-next-line no-param-reassign
      visit.soughtEdit = keptEdit.eventId;
      messageBoxOpened(editor);
      showEvent(keptEdit.eventId);
    }
  }, [editDraftsAtom, editor, openKeptEdit, showEvent, store, visit, itemsRef]);

  return { store, editDraftsAtom, deletedUntoldRef, giveUpEdit, continueEdit, editShownRef };
};

type DeletedEditProps = {
  pushNotice: ReturnType<typeof usePushNotice>;
  items: ReadonlyArray<TimelineItem>;
  editId?: string;
  onEdit: (item?: EventItem, byItself?: boolean) => void;
  onEditedItem: (item: EventItem) => void;
  deletedUntoldRef: RefObject<boolean>;
  openedItselfRef: RefObject<boolean>;
  editShownRef: RefObject<string | undefined>;
};
export const useDeletedEdit = (props: DeletedEditProps) => {
  const { pushNotice, items, editId, onEdit, onEditedItem, deletedUntoldRef } = props;
  const { openedItselfRef, editShownRef } = props;
  // A message deleted while it is being edited can no longer be changed: the
  // edit ends, and the user is told why: above, if there are words to keep.
  // The message is followed by its event ID too: the timeline may give the
  // removed message a new item, and a backend that started anew gives all of
  // them new ones. Before the browser draws: the edit stays in sight.
  const editEventIdRef = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    if (!editId) {
      editEventIdRef.current = undefined;
      if (deletedUntoldRef.current) pushNotice('The message was deleted.');
      deletedUntoldRef.current = false;
      return;
    }
    const byId = items.find((entry) => entry.kind === 'event' && entry.id === editId);
    if (byId?.kind === 'event' && byId.eventId) editEventIdRef.current = byId.eventId;
    const editEventId = editEventIdRef.current;
    const edited =
      byId ??
      (editEventId
        ? items.find((entry) => entry.kind === 'event' && entry.eventId === editEventId)
        : undefined);
    if (edited?.kind !== 'event') return;
    if (edited.body.t !== 'redacted') {
      // Under another name it is still the same edit: it is not gone to, and
      // has the caret only if it had it and nothing else took it since.
      if (edited.id !== editId) {
        editShownRef.current = edited.id;
        openedItselfRef.current = !caretIsOfEdit(edited.eventId);
      }
      onEditedItem(edited);
      return;
    }
    deletedUntoldRef.current = true;
    onEdit(undefined);
  }, [
    editId,
    items,
    onEdit,
    onEditedItem,
    pushNotice,
    deletedUntoldRef,
    openedItselfRef,
    editShownRef,
  ]);
};
