import { pageMayEndUnheard } from '../../host/ways';
import React, {
  KeyboardEventHandler,
  RefObject,
  forwardRef,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { useAtom, useAtomValue, useSetAtom, useStore } from 'jotai';
import { isKeyHotkey } from 'is-hotkey';
import { ReactEditor } from 'slate-react';
import { Transforms, Editor, Descendant, Node, Range } from 'slate';
import {
  Box,
  Chip,
  Dialog,
  Icon,
  IconButton,
  Icons,
  Line,
  Overlay,
  OverlayBackdrop,
  Scroll,
  Text,
  config,
  toRem,
} from 'folds';
import { monitorForElements } from '@atlaskit/pragmatic-drag-and-drop/adapter/element-adapter';
import { extractClosestEdge } from '@atlaskit/pragmatic-drag-and-drop-hitbox/closest-edge/extract-closest-edge';
import { OverlayCenter } from '../../components/OverlayCenter';
import { PackImageReader } from '../../plugins/custom-emoji';

import {
  BlockType,
  CustomEditor,
  Toolbar,
  toggleKeyboardShortcut,
  toMatrixCustomHTML,
  toPlainText,
  AutocompletePrefix,
  resetEditor,
  RoomMentionAutocomplete,
  UserMentionAutocomplete,
  EmoticonAutocomplete,
  createCommandElement,
  createEmoticonElement,
  moveCursor,
  resetEditorHistory,
  customHtmlEqualsPlainText,
  trimCustomHtml,
  isEmptyEditor,
  getBeginCommand,
  trimCommand,
  isBoxEmpty,
  getWrittenChildren,
  isChangeHeld,
  endComposing,
} from '../../components/editor';
import { collectMentions } from '../../components/editor/output';
import { EmojiBoard, EmojiBoardTab } from '../../components/emoji-board';
import { useKeyboardHeight } from '../../hooks/useKeyboardHeight';
import { navigateAfterModalHistory, useModalHistoryClose } from '../../hooks/useModalHistoryClose';
import { DownloadToasts } from './DownloadToasts';
import { NoticeToasts } from './NoticeToasts';
import { ReplacedLine } from '../replaced-identity';
import { useTypingNotice } from '../../hooks/useTypingNotice';
import { usePrepareToEncrypt } from '../../hooks/usePrepareToEncrypt';
import { useEscapeWhile } from '../../hooks/useEscapeWhile';
import { escapeTaken, takeEscape } from '../../utils/escapeTaken';
import { overlayOpen } from '../../utils/dom';
import { pointerInput } from '../../utils/pointerInput';
import { useFilePicker } from '../../hooks/useFilePicker';
import { useFilePasteHandler } from '../../hooks/useFilePasteHandler';
import { isEditorLocked, lockEditor } from '../../components/editor/lock';
import { useFileDropZone } from '../../hooks/useFileDrop';
import { TUploadContent } from '../../utils/matrix';
import {
  IReplyDraft,
  TUploadCaption,
  TUploadItem,
  TUploadMetadata,
  draftKey,
  keepLiveMsgDraft,
  restoreDraftWordsAtom,
  restoreRoomInputDraftAtom,
  roomIdToHandedFilesAtomFamily,
  roomIdToMsgDraftAtomFamily,
  roomIdToReplyDraftAtomFamily,
  roomIdToUploadItemsAtomFamily,
  roomUploadAtomFamily,
} from '../../state/room/roomInputDrafts';
import { UploadCardRenderer } from '../../components/upload-card';
import { isUploadItemDragData, reorderIndex } from '../../components/upload-card/reorder';
import { UploadBoard, UploadBoardContent, UploadBoardHeader } from '../../components/upload-board';
import { Upload, UploadStatus, createUploadFamilyObserverAtom } from '../../state/upload';
import { useImageCompression } from './useImageCompression';
import { AnimatedThumbnailWorkerClient } from '../../workers/AnimatedThumbnailWorkerClient';
import {
  inspectAnimatedImageFile,
  shouldAttemptAnimatedThumbnailPreparation,
} from '../../utils/media/animatedImage';
import { AnimatedThumbnailPrepResult } from '../../utils/media/animatedThumbnailTypes';
import {
  MediaOutboxEntry,
  createOutboxEntry,
  createTextOutboxEntry,
  getOutboxThumbnailClient,
  isToBeSent,
  roomOutboxAtomFamily,
  outboxAtom,
  registerOutboxThumbnailClient,
} from '../../state/outbox';
import { composerSent } from '../../state/room/movedTexts';
import { buildStickerSend } from '../../state/outbox/sends';
import { RoomOutboxTray } from '../outbox';
import { textToDraft } from '../share/stageShare';
import { previewOfRawEvent } from '../../components/message/eventPreviewText';
import { getFileName } from '../../utils/fileName';
import { useMediaConfig } from '../../hooks/useMediaConfig';
import { RoomInputAddButton } from './RoomInputAddButton';
import { CommandAutocomplete } from './CommandAutocomplete';
import { useSuggestionQuery } from './useSuggestionQuery';
import { PollCreateDialog } from '../../components/poll-create/PollCreateDialog';
import { POLL_REFUSED, useCanStartPoll } from '../../components/poll-create/pollPermission';
import { Command, useCommands } from '../../hooks/useCommands';
import { useSetting } from '../../state/preferences';
import { getMentionContent, trimReplyFromBody } from '../../utils/room';
import { hasSpoiler } from '../../utils/spoilers';
import { scaleSystemEmojiWithSpoilers } from '../../plugins/react-custom-html-parser';
import { EditAborted, getMessageEditInitialValue, saveMessageEdit } from './message/messageEdit';
import { isCancelledEdit, useEditSave } from './message/useEditSave';
import { mobileOrTablet } from '../../utils/user-agent';
import { isInstallingUpdate } from '../../utils/desktop';
import { onUpdateReload, takeCarriedFiles } from '../../state/updateCarry';
import { useElementSizeObserver } from '../../hooks/useElementSizeObserver';
import { ReplyLayout, ThreadIndicator } from '../../components/message';
import { useSenderLook } from '../../hooks/usePowerTags';
import { useMemberNameColor } from '../../hooks/useNameColor';
import { useRoomDetails } from '../../hooks/useRoomDetails';
import { useComposingCheck } from '../../hooks/useComposingCheck';
import { PopOut } from '../../components/popout';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { usePushNotice } from '../../hooks/useNotice';
import { EventItem, Focus, JsonValue } from '../../../backend/protocol.gen';
import { useAccount, useCommand, useRetainStream, useSignIn } from '../../../backend/hooks';
import { isSignInRetired } from '../../state/signIns';
import { messageBoxOpened, useKeptEdit } from './message/keptEdit';
import { memberName, useMember } from '../../hooks/useMembers';
import { useIgnoredUsers } from '../../hooks/useIgnoredUsers';
import { nameInWords } from '../../utils/nameInWords';

// Sends are fire-and-forget by design (the composer frees on submit, never on
// completion), so every send promise needs a terminal handler or the rejection
// goes unhandled. A failed edit also gets a notice.
const logSendError = (error: unknown) => {
  console.error('[RoomInput] Failed to send event:', error);
};

/** The slash commands that only change how the text is sent. */
const TextCommand = {
  Me: 'me',
  Notice: 'notice',
  Shrug: 'shrug',
  TableFlip: 'tableflip',
  UnFlip: 'unflip',
} as const;
/** How long after the last key the text in the composer is written down. */
const LIVE_DRAFT_MS = 100;

/** How long what a room allows may take before the composer says it waits. */
const PERMISSIONS_LATE_MS = 1000;

const SHRUG = '¯\\_(ツ)_/¯';
const TABLEFLIP = '(╯°□°)╯︵ ┻━┻';
const UNFLIP = '┬─┬ノ( º_ºノ)';

const LIVE: Focus = { t: 'live' };

/**
 * How many times files given to a draft are still being read, and the message
 * that was sent meanwhile: it goes once they are on the board, and once the
 * room is known to take it. The box of the draft can be another one by then.
 */
const filesBeingRead = new Map<string, number>();
/** Counts files that are read for a draft, from `1` to `-1`: what is sent waits for them. */
const countReading = (draftId: string, by: 1 | -1) => {
  const count = (filesBeingRead.get(draftId) ?? 0) + by;
  if (count > 0) filesBeingRead.set(draftId, count);
  else filesBeingRead.delete(draftId);
};
const sendWhenReadyRef: { current?: { draftId: string; children: Descendant[] } } = {};

interface RoomInputProps {
  editor: Editor;
  /** Dropping files anywhere on this element attaches them. */
  fileDropContainerRef: RefObject<HTMLElement | null>;
  roomName: string;
  roomId: string;
  direct: boolean;
  showHidden: boolean;
  /** The variant from which the edit item was picked. */
  editShowHidden?: boolean;
  /** While room details load, the editor accepts drafts but cannot send. */
  canSend: boolean;
  /** The message being edited, as it was when editing began. */
  editItem?: EventItem;
  /** The timeline the message being edited was picked from; the live one when absent. */
  editFocus?: Focus;
  /** The room view and route the edit belongs to. */
  editScope: string;
  /** The timeline what is written goes to: the live one, or a thread. */
  sendFocus?: Focus;
  onEdit?: (item?: EventItem) => void;
  /** The view whose edit was left open and waits to be gone on with, by its draft key. */
  editWaitsIn?: string;
  onContinueEdit?: () => void;
  /** Called once after submit with the destination of what was handed over. */
  onSent?: (threadId?: string) => void;
  onOutboxCardsChanged?: () => void;
  /**
   * Notifies when the mobile inline emoji board opens/closes, so the room view
   * can hide the read-receipt bar that would otherwise sit below the board and
   * flash into view as the board resizes.
   */
  onInlineEmojiOpenChange?: (open: boolean) => void;
}
export const RoomInput = forwardRef<HTMLDivElement, RoomInputProps>(
  (
    {
      editor,
      fileDropContainerRef,
      roomId,
      roomName,
      direct,
      showHidden,
      editShowHidden = showHidden,
      canSend,
      editItem,
      editFocus = LIVE,
      editScope,
      sendFocus = LIVE,
      onEdit,
      editWaitsIn,
      onContinueEdit,
      onSent,
      onOutboxCardsChanged,
      onInlineEmojiOpenChange,
    },
    ref
  ) => {
    const ownUserId = useAccount();
    // Ready before "@" is typed, so that the suggestions open in their order.
    useRetainStream('mentionRecency', { roomId }, ownUserId);
    const command = useCommand();
    const focus = sendFocus;
    const commands = useCommands(roomId);
    // What the poll being made asked at first; undefined while none is made.
    const [pollDialog, setPollDialog] = useState<string>();
    // On a phone, polls are made from the add menu instead.
    const mobileScreen = useScreenSizeContext() === ScreenSize.Mobile;
    const [enterForNewline] = useSetting('enterForNewline');
    const [isMarkdown] = useSetting('markdown');
    const hideActivity = !useSetting('activity')[0];
    const emojiBtnRef = useRef<HTMLButtonElement>(null);
    const pushNotice = usePushNotice();

    // The draft belongs to where it is written: the room's main timeline, or
    // the thread the composer writes into. Moving to another puts the
    // editor's text away in the draft it was written for (see the effect
    // that saves it) and brings the other's back, as moving to another room
    // does.
    const threadRootId = focus.t === 'thread' ? focus.rootId : undefined;
    const signIn = useSignIn();
    const draftId = draftKey(ownUserId, roomId, threadRootId, signIn);
    // Moved texts are staged in the room's main composer.
    const movedTextsRoom = threadRootId === undefined ? roomId : undefined;
    const textDraftAtom = roomIdToMsgDraftAtomFamily(draftId);
    const [msgDraft, setMsgDraft] = useAtom(textDraftAtom);
    const [replyDraft, setReplyDraft] = useAtom(roomIdToReplyDraftAtomFamily(draftId));
    const replyUserID = replyDraft?.userId;
    const replyMember = useMember(roomId, replyUserID ?? '');
    // A reply to someone the account ignores shows nothing of theirs, as the
    // timeline's line does not.
    const ignoredUsers = useIgnoredUsers();
    const ignoredUsersRef = useRef(ignoredUsers);
    ignoredUsersRef.current = ignoredUsers;
    const replyIgnored = !!replyUserID && ignoredUsers.includes(replyUserID);

    // On touch the message is edited in-place in this composer (Discord-style),
    // not in a separate drawer/inline editor. The edit state is owned by the
    // room view and shared with the timeline; desktop keeps its inline editor
    // and ignores this.
    const composerEdit = mobileOrTablet();
    const editing = composerEdit && !!editItem;
    const editKey = editItem && `${editShowHidden}:${editItem.id}`;
    // Lock the text from Save until the answer. Cancel can stop a reply
    // lookup or an edit waiting for its local echo to be sent. A save of a
    // server event locks Cancel once it is handed to the backend.
    const [editSaving, setEditSaving] = useState(false);
    const [editHandedOver, setEditHandedOver] = useState(false);
    const editSaveRef = useRef<AbortController>(undefined);
    const editUnlockRef = useRef<() => void>(undefined);
    const editSavingRef = useRef(false);
    const { save: saveEdit, cancel: cancelEditSave } = useEditSave();
    /** Stops a lookup or an edit that can still be waiting on its local echo. */
    const abortSave = useCallback((): boolean => {
      if (editSavingRef.current) return false;
      const save = editSaveRef.current;
      if (save) {
        save.abort();
        cancelEditSave();
        editSaveRef.current = undefined;
        editUnlockRef.current?.();
        setEditSaving(false);
      }
      return true;
    }, [cancelEditSave]);
    // Before the effects that take the edit out of the editor.
    const {
      keptText,
      changed: editChanged,
      end: endKeptEdit,
      handOver,
    } = useKeptEdit({
      account: ownUserId,
      draftId,
      item: editing ? editItem : undefined,
      editor,
      isMarkdown,
      onChangedElsewhere: abortSave,
    });
    const cancelEdit = useCallback(() => {
      endKeptEdit();
      onEdit?.(undefined);
    }, [endKeptEdit, onEdit]);
    const abortEdit = useCallback(() => {
      if (abortSave()) cancelEdit();
    }, [abortSave, cancelEdit]);
    useEscapeWhile(editing && editSaving && !editHandedOver, abortEdit);

    // Leaving detaches a handed-over save from the composer. Earlier saves
    // are still abortable. Release the editor before swapping drafts.
    useLayoutEffect(
      () => () => {
        const save = editSaveRef.current;
        if (!save) return;
        if (!editSavingRef.current) {
          save.abort();
          cancelEditSave();
        }
        editSaveRef.current = undefined;
        editSavingRef.current = false;
        editUnlockRef.current?.();
        setEditSaving(false);
        setEditHandedOver(false);
      },
      [editKey, draftId, editFocus, cancelEditSave]
    );

    // The same color the timeline gives the name.
    const details = useRoomDetails(roomId);
    const senderLook = useSenderLook(roomId, details, direct);
    // The homeserver refuses a poll from someone the room does not let start
    // one, after the dialog would have closed; so it is not offered then.
    const pollPermission = useCanStartPoll(roomId);
    const canPoll = canSend && pollPermission;
    // What the room allows comes a moment after it opens. Until then the box
    // looks as in most rooms, instead of changing under the eyes; only when it
    // takes long does it say that it takes no more than a draft.
    const [permissionsLate, setPermissionsLate] = useState(false);
    const permissionsKnown = details !== undefined;
    useEffect(() => {
      if (permissionsKnown) return undefined;
      const timer = window.setTimeout(() => setPermissionsLate(true), PERMISSIONS_LATE_MS);
      return () => {
        window.clearTimeout(timer);
        setPermissionsLate(false);
      };
    }, [permissionsKnown]);
    const permissionsComing = !permissionsKnown && !permissionsLate;
    const showsSend = canSend || permissionsComing;
    const showsPoll = canPoll || permissionsComing;
    // The replied-to name in the color the timeline gives it.
    const replyColorUser = replyUserID && !replyIgnored ? replyUserID : undefined;
    const replyUsernameColor = useMemberNameColor(
      roomId,
      replyColorUser,
      replyColorUser ? senderLook(replyColorUser) : undefined
    );

    const [toolbar, setToolbar] = useSetting('formattingToolbar');
    const {
      query: draftQuery,
      close: closeSuggestions,
      onPress: keyPressed,
      onBeforeWrite,
      onWritten: writtenForSuggestions,
      onTextChange: textChanged,
      onRelease: keyReleased,
    } = useSuggestionQuery(editor);
    const autocompleteQuery = canSend ? draftQuery : undefined;

    const sendTypingStatus = useTypingNotice(roomId);
    const prepareToEncrypt = usePrepareToEncrypt(roomId);
    useLayoutEffect(() => {
      if (canSend && hideActivity) sendTypingStatus(false);
    }, [canSend, hideActivity, sendTypingStatus]);
    useEffect(() => {
      if (canSend && ReactEditor.isFocused(editor)) prepareToEncrypt();
    }, [canSend, editor, prepareToEncrypt]);

    const [uploadBoard, setUploadBoard] = useState(true);
    const [selectedFiles, setSelectedFiles] = useAtom(roomIdToUploadItemsAtomFamily(draftId));
    const selectedFilesRef = useRef(selectedFiles);
    selectedFilesRef.current = selectedFiles;
    const animatedThumbnailClientRef = useRef<AnimatedThumbnailWorkerClient>(undefined);
    const initializedAnimatedUploadsRef = useRef(new Set<string>());
    const uploadFamilyObserverAtom = createUploadFamilyObserverAtom(
      roomUploadAtomFamily,
      selectedFiles.map((f) => f.file)
    );
    const setOutbox = useSetAtom(outboxAtom);
    const jotaiStore = useStore();
    // A reply can name a different destination, for example when "Reply in
    // thread" was picked in the main timeline.
    const threadFor = useCallback(
      (reply?: IReplyDraft) => reply?.threadRoot ?? threadRootId,
      [threadRootId]
    );

    const sendView = useRef(0);
    // Queue acceptance must not interrupt a newer edit or an event jump
    // that kept the same timeline loaded.
    useLayoutEffect(
      () => () => {
        sendView.current += 1;
      },
      [draftId, editScope, editKey]
    );

    const sendMessage = useCallback(
      (
        content: Record<string, JsonValue>,
        reply?: IReplyDraft,
        eventType?: string,
        draftFragment?: Descendant[]
      ) => {
        const threadId = threadFor(reply);
        const view = sendView.current;
        const navigate = () => {
          if (!editing && sendView.current === view) onSent?.(threadId);
        };
        // A reply into a thread opens it at once: what is typed next is meant
        // for the thread, whose message box has the reply's card, should it
        // not be taken. A submission waiting behind another entry can open its
        // destination at once, too. Any other waits for queue acceptance.
        const opens = threadId !== undefined && threadId !== threadRootId;
        const atOnce = opens || jotaiStore.get(roomOutboxAtomFamily(roomId)).some(isToBeSent);
        setOutbox({
          type: 'ADD',
          entry: createTextOutboxEntry({
            roomId,
            threadId,
            showHidden,
            draftThreadId: threadRootId ?? null,
            replyDraft: reply,
            draftFragment,
            content,
            replyTo: reply?.eventId,
            eventType,
            onAccepted: atOnce ? undefined : navigate,
          }),
        });
        if (atOnce) queueMicrotask(navigate);
      },
      [jotaiStore, roomId, threadRootId, threadFor, showHidden, setOutbox, onSent, editing]
    );
    // Same limit (and same comparison) the upload card uses for its
    // `fileSizeExceeded` error and "Compress to send" rescue.
    const mediaConfig = useMediaConfig();
    const maxUploadSize = mediaConfig['m.upload.size'] || Infinity;

    // A staged file belongs to the draft it was staged in. Work on it that
    // ends after the user moved to another destination (an inspection, an
    // animated thumbnail) still lands on it there.
    const uploadDraftsRef = useRef(new Map<string, string>());
    const stagedUpload = useCallback(
      (itemId: string) => {
        const owner = uploadDraftsRef.current.get(itemId);
        if (!owner) return undefined;
        const listAtom = roomIdToUploadItemsAtomFamily(owner);
        const item = jotaiStore.get(listAtom).find((upload) => upload.id === itemId);
        return item ? { listAtom, item } : undefined;
      },
      [jotaiStore]
    );
    const replaceUploadItem = useCallback(
      (itemId: string, replace: (item: TUploadItem) => TUploadItem) => {
        const staged = stagedUpload(itemId);
        if (!staged) return;
        jotaiStore.set(staged.listAtom, {
          type: 'REPLACE',
          item: staged.item,
          replacement: replace(staged.item),
        });
      },
      [jotaiStore, stagedUpload]
    );

    const findUploadItem = useCallback((id: string) => stagedUpload(id)?.item, [stagedUpload]);
    // `handleRemoveUpload` comes later and needs the compression's items.
    const removeUploadRef = useRef<(upload: TUploadContent) => void>(() => undefined);
    const removeUploadItem = useCallback(
      (id: string) => {
        const item = findUploadItem(id);
        if (item) removeUploadRef.current(item.file);
      },
      [findUploadItem]
    );
    const {
      buildItems: buildUploadItems,
      toggleVariant: toggleCompressionVariant,
      rescue: rescueCompression,
      dialog: compressionDialog,
    } = useImageCompression({
      selectedFiles,
      findItem: findUploadItem,
      replaceUploadItem,
      removeItem: removeUploadItem,
    });

    const handedAtom = roomIdToHandedFilesAtomFamily(draftId);
    const sayRefused = useCallback(
      (names: string[]) => {
        if (names.length === 0) return;
        pushNotice(
          `Couldn’t attach these items. They’re folders or Dirac couldn’t read them. ${names.join(
            ', '
          )}`,
          'error'
        );
      },
      [pushNotice]
    );
    const handleFiles = useCallback(
      async (files: File[], folders: string[] = []) => {
        // Until the room lets the account send, they wait as a share does.
        if (!canSend) {
          jotaiStore.set(handedAtom, [...jotaiStore.get(handedAtom), ...files]);
          sayRefused(folders);
          return;
        }
        setUploadBoard(true);
        countReading(draftId, 1);
        const built = await buildUploadItems(files);
        countReading(draftId, -1);
        const fileItems = built.filter((item) => item !== undefined);
        // The message was to go with a file that it does not get.
        if (fileItems.length === 0 && sendWhenReadyRef.current?.draftId === draftId) {
          sendWhenReadyRef.current = undefined;
        }
        fileItems.forEach((item) => uploadDraftsRef.current.set(item.id, draftId));
        setSelectedFiles({
          type: 'PUT',
          item: fileItems,
        });
        sayRefused([
          ...folders,
          ...files.filter((_, index) => !built[index]).map((file) => getFileName(file)),
        ]);
      },
      [canSend, draftId, handedAtom, jotaiStore, setSelectedFiles, buildUploadItems, sayRefused]
    );
    // Files handed to this draft from outside (a share) or while the room was
    // loading are taken in as if they were picked here, once the room lets
    // the account send.
    const handedFiles = useAtomValue(handedAtom);
    useEffect(() => {
      // Read from the store, not the render: each file is taken once.
      const files = jotaiStore.get(handedAtom);
      if (!canSend || files.length === 0) return;
      jotaiStore.set(handedAtom, []);
      handleFiles(files);
    }, [canSend, handedAtom, handedFiles, jotaiStore, handleFiles]);
    // Files attached here before an update's reload are attached again.
    useEffect(() => {
      let cancelled = false;
      countReading(draftId, 1);
      takeCarriedFiles(draftId, () => cancelled).then(async (all) => {
        const carried = all.filter(({ lost }) => !lost);
        if (carried.length) setUploadBoard(true);
        const built = await buildUploadItems(carried.map(({ file }) => file));
        countReading(draftId, -1);
        const fileItems = built
          .map((item, index) =>
            item && carried[index]?.spoiler
              ? { ...item, metadata: { ...item.metadata, markedAsSpoiler: true } }
              : item
          )
          .filter((item) => item !== undefined);
        const waits = sendWhenReadyRef.current?.draftId === draftId;
        // The message was to go with a file that it does not get.
        if (all.length && !fileItems.length && waits) sendWhenReadyRef.current = undefined;
        fileItems.forEach((item) => uploadDraftsRef.current.set(item.id, draftId));
        // Those handed to the box are only read now, and it goes with them.
        if (fileItems.length || (waits && !jotaiStore.get(handedAtom).length)) {
          setSelectedFiles({ type: 'PUT', item: fileItems });
        }
        sayRefused(all.filter(({ lost }) => lost).map(({ file }) => file.name));
      });
      return () => {
        cancelled = true;
      };
      // Once per draft: a later carry is for a later load.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [draftId]);
    const pickFile = useFilePicker(handleFiles, true);
    const handlePaste = useFilePasteHandler(handleFiles);
    const dropZoneVisible = useFileDropZone(fileDropContainerRef, handleFiles);

    const composerRef = useRef<HTMLDivElement>(null);
    // A narrow composer (a phone, or a timeline narrowed by a column beside
    // it) keeps its text room: stickers stay in the emoji board's tab and
    // polls in the add menu.
    const [hideStickerBtn, setHideStickerBtn] = useState(document.body.clientWidth < 500);

    const isComposing = useComposingCheck();

    const getAnimatedThumbnailClient = useCallback(() => {
      if (!animatedThumbnailClientRef.current) {
        animatedThumbnailClientRef.current = new AnimatedThumbnailWorkerClient(
          ({ jobId, result, inspection }) => {
            replaceUploadItem(jobId, (item) => ({
              ...item,
              animatedImage: inspection ?? item.animatedImage,
              animatedThumbnail: {
                ...item.animatedThumbnail,
                ...result,
              },
            }));
          }
        );
      }
      return animatedThumbnailClientRef.current;
    }, [replaceUploadItem]);

    useLayoutEffect(() => {
      selectedFiles.forEach((item) => uploadDraftsRef.current.set(item.id, draftId));
    }, [draftId, selectedFiles]);

    // The board lists files in send order, top to bottom — the same order they
    // will take in the timeline right above it — so a new file is appended at
    // the bottom, nearest the composer. A plain overflow container keeps the
    // viewport where it was, so once the list overflows a new file would land
    // off-screen with no cue. Follow the list whenever it grows, chat-log
    // style; removals, reorders and in-place replacements leave the scroll
    // position alone.
    const uploadBoardScrollRef = useRef<HTMLDivElement>(null);
    const uploadBoardCountRef = useRef(selectedFiles.length);
    useLayoutEffect(() => {
      const grew = selectedFiles.length > uploadBoardCountRef.current;
      uploadBoardCountRef.current = selectedFiles.length;
      const scroll = uploadBoardScrollRef.current;
      if (grew && scroll) {
        scroll.scrollTop = scroll.scrollHeight;
      }
    }, [selectedFiles]);

    const handleMoveUpload = useCallback(
      (itemId: string, toIndex: number) => {
        // By id, not by object: compression, encryption and thumbnail work all
        // REPLACE items asynchronously, so a reference taken from the render
        // (or from `selectedFilesRef`) can be stale by the time a drop lands.
        setSelectedFiles({ type: 'MOVE', match: (item) => item.id === itemId, index: toIndex });
      },
      [setSelectedFiles]
    );

    // Card-to-card drags inside the board. The monitor is app-global, so it is
    // keyed on the upload-item payload; a drop belonging to another mounted
    // composer matches nothing in this room's list and the MOVE is a no-op.
    useEffect(
      () =>
        monitorForElements({
          canMonitor: ({ source }) => isUploadItemDragData(source.data),
          onDrop: ({ source, location }) => {
            const target = location.current.dropTargets[0];
            if (!target) return;
            if (!isUploadItemDragData(source.data) || !isUploadItemDragData(target.data)) return;
            const edge = extractClosestEdge(target.data);
            handleMoveUpload(
              source.data.itemId,
              reorderIndex(source.data.index, target.data.index, edge)
            );
          },
        }),
      [handleMoveUpload]
    );

    useEffect(
      () => () => {
        const client = animatedThumbnailClientRef.current;
        // A message on its way still needs what is made of its pictures. The
        // worker ends by itself some time after its last one.
        const needed =
          client &&
          jotaiStore.get(outboxAtom).some(({ id }) => getOutboxThumbnailClient(id) === client);
        if (!needed) client?.terminate();
        animatedThumbnailClientRef.current = undefined;
        initializedAnimatedUploadsRef.current.clear();
      },
      [jotaiStore]
    );

    useEffect(() => {
      selectedFiles.forEach((fileItem) => {
        if (!fileItem.originalFile.type.startsWith('image')) return;
        if (initializedAnimatedUploadsRef.current.has(fileItem.id)) return;

        initializedAnimatedUploadsRef.current.add(fileItem.id);
        replaceUploadItem(fileItem.id, (item) => ({
          ...item,
          animatedThumbnail: {
            ...item.animatedThumbnail,
            status: 'queued',
            startedAt: item.animatedThumbnail.startedAt ?? Date.now(),
            updatedAt: Date.now(),
            progress: 0,
            reason: 'Inspecting image upload for animated thumbnail generation',
          },
        }));

        (async () => {
          const inspection = await inspectAnimatedImageFile(fileItem.originalFile);
          const shouldAttempt = shouldAttemptAnimatedThumbnailPreparation(inspection);

          replaceUploadItem(fileItem.id, (item) => {
            const nextAnimatedThumbnail: AnimatedThumbnailPrepResult = shouldAttempt
              ? {
                  ...item.animatedThumbnail,
                  status: 'queued',
                  attempted: true,
                  updatedAt: Date.now(),
                  reason: 'Queued animated thumbnail generation',
                }
              : {
                  status: 'idle',
                  attempted: false,
                  startedAt: item.animatedThumbnail.startedAt,
                  updatedAt: Date.now(),
                  progress: 1,
                  reason: inspection.animated
                    ? 'Animated thumbnail generation is not needed for this upload'
                    : 'Image is not animated',
                };

            return {
              ...item,
              animatedImage: inspection,
              animatedThumbnail: nextAnimatedThumbnail,
            };
          });

          if (shouldAttempt && stagedUpload(fileItem.id)) {
            getAnimatedThumbnailClient().start(fileItem.id, fileItem.originalFile);
          }
        })().catch((error) => {
          replaceUploadItem(fileItem.id, (item) => ({
            ...item,
            animatedThumbnail: {
              status: 'failed',
              attempted: true,
              startedAt: item.animatedThumbnail.startedAt,
              updatedAt: Date.now(),
              progress: 1,
              reason:
                error instanceof Error ? error.message : 'Animated thumbnail inspection failed',
            },
          }));
        });
      });
    }, [selectedFiles, replaceUploadItem, stagedUpload, getAnimatedThumbnailClient]);

    const handleFileMetadata = useCallback(
      (fileItem: TUploadItem, metadata: TUploadMetadata) => {
        replaceUploadItem(fileItem.id, (item) => ({ ...item, metadata }));
      },
      [replaceUploadItem]
    );

    const handleRemoveUpload = useCallback(
      (upload: TUploadContent | TUploadContent[]) => {
        const uploads = Array.isArray(upload) ? upload : [upload];
        const removedItems = selectedFilesRef.current.filter((f) =>
          uploads.find((candidate) => candidate === f.file)
        );
        setSelectedFiles({
          type: 'DELETE',
          item: removedItems,
        });
        removedItems.forEach((item) => {
          uploadDraftsRef.current.delete(item.id);
          initializedAnimatedUploadsRef.current.delete(item.id);
          animatedThumbnailClientRef.current?.cancel(item.id);
          animatedThumbnailClientRef.current?.forget(item.id);
          roomUploadAtomFamily.remove(item.file);
        });
      },
      [setSelectedFiles]
    );

    removeUploadRef.current = handleRemoveUpload;

    const handleCancelUpload = (uploads: Upload[]) => {
      uploads.forEach((upload) => {
        if (upload.status === UploadStatus.Loading) upload.task.cancel();
      });
      handleRemoveUpload(uploads.map((upload) => upload.file));
    };

    /** Whether the composer holds nothing of the draft `key` that is not in the draft itself. */
    const boxFreeRef = useRef<(key: string) => boolean>(() => true);
    boxFreeRef.current = (key) =>
      !filesBeingRead.has(key) &&
      (key !== draftId || (!editing && isBoxEmpty(editor) && !isEditorLocked(editor)));

    // Earlier journal records only know the destination. A reply written in
    // the room opened its thread: there it goes back to the box one has there.
    const draftOfEntry = useCallback(
      (entry: MediaOutboxEntry) => {
        const { draftThreadId, threadId } = entry;
        const here = draftThreadId === undefined || threadId === threadRootId;
        const origin = here ? threadId : draftThreadId;
        return draftKey(ownUserId, entry.roomId, origin ?? undefined, signIn);
      },
      [ownUserId, signIn, threadRootId]
    );
    // A canceled message goes back to the view it was composed in. Answers
    // false when there is no room for it: something else is being written.
    const restoreCancelledEntry = useCallback(
      (entry: MediaOutboxEntry): boolean => {
        if (entry.text?.eventType) return true; // A sticker has no composer draft.
        const key = draftOfEntry(entry);
        if (!boxFreeRef.current(key)) return false;
        const legacyId = entry.replyTo ? undefined : entry.text?.replyTo;
        const legacyReply: IReplyDraft | undefined = legacyId
          ? { eventId: legacyId, body: 'Message unavailable', threadRoot: entry.threadId }
          : undefined;
        const fragment =
          entry.draftFragment ?? (entry.caption?.body ? textToDraft(entry.caption.body) : []);
        // The files the backend does not have yet, as new ones: what was
        // prepared of them went with the entry.
        const files = entry.items.slice(entry.issued).map(
          (item): TUploadItem => ({
            ...item,
            id: window.crypto.randomUUID(),
            animatedImage: undefined,
            animatedThumbnail: { status: 'idle' },
          })
        );
        // Without words the first file takes the reply, and it has gone.
        const replied = entry.issued > 0 && !entry.caption;
        const restored = jotaiStore.set(
          restoreRoomInputDraftAtom,
          key,
          fragment,
          replied ? undefined : entry.replyTo ?? legacyReply,
          files
        );
        if (!restored) return false;
        if (key === draftId && files.length > 0) setUploadBoard(true);
        if (!legacyReply) return true;

        // Keep the explicit relation even if the original event is unavailable.
        const replyAtom = roomIdToReplyDraftAtomFamily(key);
        command('event.raw', { roomId: entry.roomId, eventId: legacyReply.eventId }).then(
          (event) => {
            if (jotaiStore.get(replyAtom) !== legacyReply) return;
            const preview = previewOfRawEvent(event);
            if (preview.sender && ignoredUsersRef.current.includes(preview.sender)) return;
            jotaiStore.set(replyAtom, {
              ...legacyReply,
              userId: preview.sender,
              body: preview.body,
            });
          },
          () => undefined
        );
        return true;
      },
      [draftOfEntry, draftId, jotaiStore, command]
    );
    // Whether words stand in the box: a message taken back waits for it.
    const [wordsInBox, setWordsInBox] = useState(false);

    useElementSizeObserver(
      useCallback(() => composerRef.current ?? document.body, []),
      useCallback((width) => setHideStickerBtn(width < 480), [])
    );

    // A phone edit temporarily replaces the editor contents. The underlying
    // draft still belongs to the view it was written in.
    const editStateRef = useRef<{ editKey?: string; stashed: Descendant[] | null }>({
      stashed: null,
    });
    // In the Android app the text is also written down as it is typed:
    // Android ends the app without the composer ever leaving.
    const liveDraft = useRef<{ key?: string; timer?: number }>({});
    const keepLiveDraft = useCallback(() => {
      const live = liveDraft.current;
      window.clearTimeout(live.timer);
      live.timer = undefined;
      const { key } = live;
      if (key === undefined) return;
      const { editKey: edited, stashed } = editStateRef.current;
      // The editor holds a message being edited, and not the draft.
      if (edited !== undefined) keepLiveMsgDraft(key, stashed ?? []);
      // At once, so that a message just sent is not found here again.
      else if (isBoxEmpty(editor)) keepLiveMsgDraft(key, []);
      else {
        live.timer = window.setTimeout(() => {
          if (live.key === key) keepLiveMsgDraft(key, getWrittenChildren(editor));
        }, LIVE_DRAFT_MS);
      }
    }, [editor]);
    const handleEditorChange = useCallback(() => {
      if (editor.operations.some((operation) => operation.type !== 'set_selection')) {
        setWordsInBox(!isBoxEmpty(editor));
        if (pageMayEndUnheard()) keepLiveDraft();
        editChanged();
        textChanged();
      }
    }, [editor, keepLiveDraft, editChanged, textChanged]);

    const showTyping = useCallback(() => {
      if (!canSend) return;
      if (!hideActivity) sendTypingStatus(!isBoxEmpty(editor));
      prepareToEncrypt();
    }, [canSend, editor, hideActivity, sendTypingStatus, prepareToEncrypt]);
    // An on-screen keyboard may tell of no key, and the word it is at can be on
    // the page alone: nothing else tells of that one until it ends.
    const wordHeld = useRef(false);
    const handleWritten = useCallback(() => {
      writtenForSuggestions();
      showTyping();
      const isHeld = isChangeHeld(editor);
      // Also as it is deleted again, which is no change to the editor either.
      if (!isHeld && !wordHeld.current) return;
      wordHeld.current = isHeld;
      setWordsInBox(!isBoxEmpty(editor));
      if (pageMayEndUnheard()) keepLiveDraft();
    }, [editor, keepLiveDraft, showTyping, writtenForSuggestions]);

    useLayoutEffect(() => {
      const live = liveDraft.current;
      live.key = draftId;
      /** The draft with what the composer holds of it; undefined when that is nothing. */
      const parked = (): Descendant[] | undefined => {
        const state = editStateRef.current;
        const value = state.editKey === undefined ? getWrittenChildren(editor) : state.stashed;
        if (!value?.length || (state.editKey === undefined && isBoxEmpty(editor))) {
          return undefined;
        }
        // Its sign-in ended: nothing of it is kept.
        if (isSignInRetired(signIn) || textDraftAtom !== roomIdToMsgDraftAtomFamily(draftId)) {
          return undefined;
        }
        const draft = JSON.parse(JSON.stringify(value)) as Descendant[];
        return [...draft, ...jotaiStore.get(textDraftAtom)];
      };
      // The page is loaded again or closed with the composer still there.
      const onPageHide = () => {
        const draft = parked();
        if (draft) keepLiveMsgDraft(draftId, draft);
      };
      // The browser brought the page back as it was, the composer with it.
      const onPageShow = ({ persisted }: PageTransitionEvent) => {
        if (persisted) keepLiveMsgDraft(draftId, jotaiStore.get(textDraftAtom));
      };
      window.addEventListener('pagehide', onPageHide);
      window.addEventListener('pageshow', onPageShow);
      return () => {
        window.removeEventListener('pagehide', onPageHide);
        window.removeEventListener('pageshow', onPageShow);
        live.key = undefined;
        window.clearTimeout(live.timer);
        const draft = parked();
        if (draft) jotaiStore.set(textDraftAtom, draft);
        // What was written down as it was typed goes too: a message just sent
        // can open its thread before the editor tells of its empty box.
        else if (
          pageMayEndUnheard() &&
          !isSignInRetired(signIn) &&
          textDraftAtom === roomIdToMsgDraftAtomFamily(draftId)
        ) {
          keepLiveMsgDraft(draftId, jotaiStore.get(textDraftAtom));
        }
        editStateRef.current = { stashed: null };
        resetEditor(editor);
        resetEditorHistory(editor);
      };
    }, [draftId, editor, jotaiStore, signIn, textDraftAtom]);

    // An update's reload takes the text still in the editor along, as
    // leaving the room would park it (see `updateCarry`).
    useEffect(
      () =>
        onUpdateReload(() => {
          const state = editStateRef.current;
          const value = state.editKey === undefined ? getWrittenChildren(editor) : state.stashed;
          return value && (state.editKey !== undefined || !isBoxEmpty(editor))
            ? {
                draft: {
                  key: draftId,
                  text: JSON.parse(JSON.stringify(value)) as Descendant[],
                },
              }
            : undefined;
        }),
      [draftId, editor]
    );

    useLayoutEffect(() => {
      if (!composerEdit) return;
      const state = editStateRef.current;

      const replaceEditorContent = (value: Descendant[]) => {
        // Into a plain line: words put into one of a list become part of the list.
        resetEditor(editor);
        editor.insertFragment(value);
        moveCursor(editor);
      };

      if (editKey && editKey !== state.editKey && editItem) {
        // A word still being composed belongs to what makes room, not to the edit.
        endComposing(editor, false);
        if (state.editKey === undefined) {
          state.stashed = isEmptyEditor(editor)
            ? null
            : JSON.parse(JSON.stringify(editor.children));
        }
        state.editKey = editKey;
        replaceEditorContent(
          keptText(editItem) ?? getMessageEditInitialValue(editItem, isMarkdown)
        );
      } else if (!editKey && state.editKey !== undefined) {
        state.editKey = undefined;
        if (state.stashed) {
          replaceEditorContent(state.stashed);
        } else {
          resetEditor(editor);
        }
        state.stashed = null;
      }
    }, [composerEdit, editItem, editKey, editor, isMarkdown, keptText]);

    // The draft atom is a hand-off, not a live mirror: consume it into the
    // editor and clear it, so text staged while we're mounted (e.g. an Android
    // share) is inserted exactly once and the stager may append to a non-empty
    // atom without duplicating what already reached the editor.
    useLayoutEffect(() => {
      // This runs after the layout effect that restores the editor from a phone edit.
      if (msgDraft.length === 0 || editing) return;
      if (!editor.selection) Transforms.select(editor, Editor.end(editor, []));
      // Staged text landing at the caret of a non-empty composer (several
      // links shared in a row) must not fuse with its neighbors — pad with a
      // space where two non-space characters would otherwise touch.
      const draftText = msgDraft.map((node) => Node.string(node)).join('\n');
      const { selection } = editor;
      if (selection && Range.isCollapsed(selection)) {
        const caret = Range.start(selection);
        const beforePoint = Editor.before(editor, caret, { unit: 'character' });
        const charBefore = beforePoint
          ? Editor.string(editor, { anchor: beforePoint, focus: caret })
          : '';
        if (/\S/.test(charBefore) && /^\S/.test(draftText)) editor.insertText(' ');
      }
      Transforms.insertFragment(editor, msgDraft);
      if (editor.selection && /\S$/.test(draftText)) {
        const caret = Range.end(editor.selection);
        const afterPoint = Editor.after(editor, caret, { unit: 'character' });
        const charAfter = afterPoint
          ? Editor.string(editor, { anchor: caret, focus: afterPoint })
          : '';
        if (/\S/.test(charAfter)) {
          Transforms.insertText(editor, ' ', { at: caret });
          // Put the caret back between the inserted text and the pad space.
          Transforms.select(editor, caret);
        }
      }
      setMsgDraft([]);
    }, [editor, msgDraft, setMsgDraft, editing]);
    // After the draft was put into the editor.
    useLayoutEffect(() => messageBoxOpened(editor), [editor, draftId]);

    const submit = useCallback(() => {
      // The desktop app is installing an update, which closes it: the
      // composer keeps what was typed.
      if (isInstallingUpdate()) return;
      endComposing(editor);
      if (!canSend) {
        // The box looks ready before what the room allows is known.
        if (permissionsComing) sendWhenReadyRef.current = { draftId, children: editor.children };
        return;
      }
      if (editing && editItem) {
        if (editSaveRef.current) return;
        // The edit is what the editor holds now; leaving the edit may put
        // another draft into the same editor before the save ends.
        const { children } = editor;
        const controller = new AbortController();
        editSaveRef.current = controller;
        const unlock = lockEditor(editor);
        editUnlockRef.current = unlock;
        setEditSaving(true);
        let settled: ReturnType<typeof handOver> | undefined;
        saveMessageEdit({
          ownUserId,
          item: editItem,
          children,
          isMarkdown,
          signal: controller.signal,
          fetchEvent: (eventId) => command('event.raw', { roomId, eventId }),
          onHandOver: () => {
            if (editItem.eventId) {
              editSavingRef.current = true;
              setEditHandedOver(true);
              settled = handOver();
            }
          },
          sendEdit: (edit) =>
            saveEdit(
              {
                roomId,
                focus: editFocus,
                showHidden: editShowHidden,
                itemId: editItem.id,
                content: edit.content as JsonValue,
                mentions: edit.mentions as JsonValue,
              },
              !editItem.eventId
            ),
        })
          .then(() => {
            settled?.(false);
            // Not when the user moved on to another edit meanwhile, nor over
            // text the editor holds that was not saved.
            if (editSaveRef.current !== controller) return;
            if (editor.children !== children) return;
            cancelEdit();
            sendTypingStatus(false);
          })
          .catch((error) => {
            settled?.(true);
            if (error instanceof EditAborted || isCancelledEdit(error)) return;
            // The editor stays open with the user's text, or opens with it
            // again if its view was left.
            logSendError(error);
            pushNotice('Failed to save edit', 'error');
          })
          .finally(() => {
            unlock();
            if (editSaveRef.current !== controller) return;
            editSaveRef.current = undefined;
            editSavingRef.current = false;
            setEditSaving(false);
            setEditHandedOver(false);
          });
        return;
      }

      if (filesBeingRead.has(draftId)) {
        sendWhenReadyRef.current = { draftId, children: editor.children };
        return;
      }

      const commandName = getBeginCommand(editor);
      let plainText = toPlainText(editor.children, isMarkdown).trim();
      let customHtml = trimCustomHtml(
        toMatrixCustomHTML(editor.children, {
          allowTextFormatting: true,
          allowBlockMarkdown: isMarkdown,
          allowInlineMarkdown: isMarkdown,
        })
      );
      let msgType = 'm.text';
      const hasFiles = selectedFilesRef.current.length > 0;

      // Two staging states block the hand-off to the outbox, and both are a
      // pure no-op — nothing is consumed, so the text, the files and the reply
      // all survive untouched:
      //
      // - a compression-held item: its `file` is still the unconverted
      //   staging blob (HEIC→JPEG and compression only happen when the hold
      //   resolves). The card is showing why, and it resolves in seconds.
      // - an oversize item: the card's "Compress to send" rescue is the way
      //   out, and it only exists while the item is still staged.
      if (
        hasFiles &&
        selectedFilesRef.current.some(
          (item) => item.compression?.held === true || item.file.size > maxUploadSize
        )
      ) {
        // The card says why, so it has to be on screen.
        setUploadBoard(true);
        return;
      }

      // Hand the staged files (and the composer text folded onto the first one)
      // to the outbox, which prepares them and hands them to the backend's
      // send queue. Everything below is synchronous, so the composer is free
      // the instant the user hits send.
      const threadId = threadFor(replyDraft);
      const enqueueAttachments = (caption?: TUploadCaption, replyTo?: IReplyDraft) => {
        const items = selectedFilesRef.current;
        if (items.length === 0) return;
        const entry = createOutboxEntry({
          roomId,
          threadId,
          showHidden,
          draftThreadId: threadRootId ?? null,
          items,
          caption,
          draftFragment: caption ? editor.children : undefined,
          replyTo,
        });
        registerOutboxThumbnailClient(entry.id, animatedThumbnailClientRef.current);
        setOutbox({ type: 'ADD', entry });
        // Ownership hand-off, deliberately not `handleRemoveUpload`: the entry
        // still needs these files' animated-thumbnail jobs, so they may not be
        // torn down here. The manager releases them when the entry leaves.
        selectedFilesRef.current = [];
        setSelectedFiles({ type: 'DELETE', item: items });
        items.forEach((item) => {
          uploadDraftsRef.current.delete(item.id);
          initializedAnimatedUploadsRef.current.delete(item.id);
          roomUploadAtomFamily.remove(item.file);
        });
      };

      // Refused before anything leaves, staged files included: the files and
      // the text stay as they are.
      if (commandName === Command.Poll && !canPoll) {
        pushNotice(POLL_REFUSED, 'error');
        return;
      }

      if (commandName) {
        plainText = trimCommand(commandName, plainText);
        customHtml = trimCommand(commandName, customHtml);
      }
      if (commandName && hasFiles) {
        // A slash command is text-shaped and never folds into an attachment:
        // send any attached files as bare media and let the command run on its
        // own. One that writes a message takes the reply, as words do; with any
        // other the reply leaves with the files.
        const writes =
          commandName === TextCommand.Me || commandName === TextCommand.Notice
            ? plainText !== ''
            : Object.values<string>(TextCommand).includes(commandName);
        enqueueAttachments(undefined, writes ? undefined : replyDraft);
        if (!writes) setReplyDraft(undefined);
      }

      if (commandName === TextCommand.Me) {
        msgType = 'm.emote';
      } else if (commandName === TextCommand.Notice) {
        msgType = 'm.notice';
      } else if (commandName === TextCommand.Shrug) {
        plainText = `${SHRUG} ${plainText}`;
        customHtml = `${SHRUG} ${customHtml}`;
      } else if (commandName === TextCommand.TableFlip) {
        plainText = `${TABLEFLIP} ${plainText}`;
        customHtml = `${TABLEFLIP} ${customHtml}`;
      } else if (commandName === TextCommand.UnFlip) {
        plainText = `${UNFLIP} ${plainText}`;
        customHtml = `${UNFLIP} ${customHtml}`;
      } else if (commandName === Command.Poll) {
        setPollDialog(plainText.replace(/\s*\n\s*/g, ' ').trim());
        composerSent(ownUserId, movedTextsRoom, plainText);
        resetEditor(editor);
        resetEditorHistory(editor);
        sendTypingStatus(false);
        if (hasFiles) onSent?.(threadId);
        return;
      } else if (commandName) {
        const commandContent = commands[commandName as Command];
        if (!commandContent) {
          pushNotice(`There is no /${commandName} command`, 'error');
          if (hasFiles) onSent?.(threadId);
          return;
        }
        const typed = editor.children;
        // What the command could not do, when it did the rest.
        let left: string | undefined;
        const keepLeft = (words: string) => {
          left = words;
        };
        commandContent.exe(plainText, keepLeft).then((failure) => {
          if (!failure) return;
          const words = `/${commandName} ${left ?? plainText}`.trim();
          const again: Descendant[] =
            left === undefined
              ? typed
              : [
                  {
                    type: BlockType.Paragraph,
                    children: [
                      { text: '' },
                      createCommandElement(commandName),
                      { text: ` ${left}` },
                    ],
                  },
                ];
          // Back to be corrected, unless the user wrote on: then the notice
          // is all that is left of the words, and stays.
          const back =
            boxFreeRef.current(draftId) && jotaiStore.set(restoreDraftWordsAtom, draftId, again);
          if (back) pushNotice(failure, 'error');
          else pushNotice(`${failure}. You typed: ${words}`, 'error', { stays: true });
        });
        composerSent(ownUserId, movedTextsRoom, plainText);
        resetEditor(editor);
        resetEditorHistory(editor);
        sendTypingStatus(false);
        if (hasFiles) onSent?.(threadId);
        return;
      }

      // No command: a message with attachments hands its text to the outbox,
      // which sends it as a caption on a single file or as its own text event
      // after two or more (see `buildOutboxSendContents`). Either way the text
      // travels with the entry, so it lives and dies with its media.
      if (!commandName && hasFiles) {
        let caption: TUploadCaption | undefined;
        if (plainText !== '') {
          const captionMentions = collectMentions(ownUserId, editor);
          if (replyDraft?.userId && replyDraft.userId !== ownUserId) {
            captionMentions.users.add(replyDraft.userId);
          }
          caption = {
            body: plainText,
            formattedBody: customHtmlEqualsPlainText(customHtml, plainText)
              ? undefined
              : customHtml,
            mentions: getMentionContent(Array.from(captionMentions.users), captionMentions.room),
          };
        }
        enqueueAttachments(caption, replyDraft);
        composerSent(ownUserId, movedTextsRoom, plainText);
        resetEditor(editor);
        resetEditorHistory(editor);
        setReplyDraft(undefined);
        sendTypingStatus(false);
        onSent?.(threadId);
        return;
      }

      if (plainText === '') {
        if (hasFiles) onSent?.(threadId);
        return;
      }

      const body = plainText;
      const formattedBody = customHtml;
      const mentionData = collectMentions(ownUserId, editor);

      const content: Record<string, JsonValue> = {
        msgtype: msgType,
        body,
      };

      if (replyDraft?.userId && replyDraft.userId !== ownUserId) {
        mentionData.users.add(replyDraft.userId);
      }

      content['m.mentions'] = getMentionContent(
        Array.from(mentionData.users),
        mentionData.room
      ) as JsonValue;

      if (replyDraft || !customHtmlEqualsPlainText(formattedBody, body)) {
        content.format = 'org.matrix.custom.html';
        content.formatted_body = formattedBody;
      }
      sendMessage(content, replyDraft, undefined, editor.children);
      composerSent(ownUserId, movedTextsRoom, plainText);
      resetEditor(editor);
      resetEditorHistory(editor);
      setReplyDraft(undefined);
      sendTypingStatus(false);
    }, [
      canSend,
      permissionsComing,
      draftId,
      ownUserId,
      jotaiStore,
      roomId,
      movedTextsRoom,
      editFocus,
      editShowHidden,
      showHidden,
      onSent,
      editor,
      replyDraft,
      sendTypingStatus,
      setReplyDraft,
      isMarkdown,
      editing,
      editItem,
      cancelEdit,
      handOver,
      command,
      saveEdit,
      commands,
      pushNotice,
      setSelectedFiles,
      setOutbox,
      sendMessage,
      threadFor,
      threadRootId,
      canPoll,
      maxUploadSize,
    ]);

    // Not when the person left, or wrote on: then it waits for the next Enter.
    useEffect(() => {
      const waiting = sendWhenReadyRef.current;
      if (!waiting || !canSend || filesBeingRead.has(waiting.draftId)) return;
      sendWhenReadyRef.current = undefined;
      // A word still being composed is not in `children` yet.
      const wroteOn = waiting.children !== editor.children || isChangeHeld(editor);
      if (waiting.draftId === draftId && !wroteOn) submit();
    }, [selectedFiles, draftId, editor, canSend, submit]);

    const handleKeyDown: KeyboardEventHandler = useCallback(
      (evt) => {
        keyPressed(evt);
        if (
          (isKeyHotkey('mod+enter', evt) || (!enterForNewline && isKeyHotkey('enter', evt))) &&
          !isComposing(evt)
        ) {
          evt.preventDefault();
          if (!evt.repeat) submit();
        }
        if (isKeyHotkey('escape', evt)) {
          evt.preventDefault();
          // One press does one thing, the innermost first: the emoji board or
          // the toolbar's menu (they take it themselves), suggestions, then
          // the edit, or formats, the block and at last the reply.
          if (escapeTaken(evt.nativeEvent)) return;
          if (evt.repeat) {
            takeEscape(evt.nativeEvent);
            return;
          }
          if (autocompleteQuery) {
            const menuShown = !!document.querySelector('[data-autocomplete-menu]');
            closeSuggestions();
            if (menuShown) {
              takeEscape(evt.nativeEvent);
              return;
            }
            // A word that starts like a suggestion but brings none leaves
            // nothing on screen to close: Escape does what it does for any
            // other text (ends an edit, drops a reply, or reads the room, as
            // in v1.9.3).
          }
          if (!editing && !isEditorLocked(editor) && toggleKeyboardShortcut(editor, evt)) {
            takeEscape(evt.nativeEvent);
            return;
          }
          if (editing) {
            takeEscape(evt.nativeEvent);
            // A save on its way cannot be taken back.
            abortEdit();
            return;
          }
          if (replyDraft) takeEscape(evt.nativeEvent);
          setReplyDraft(undefined);
        }
      },
      [
        editor,
        submit,
        replyDraft,
        setReplyDraft,
        enterForNewline,
        autocompleteQuery,
        closeSuggestions,
        keyPressed,
        isComposing,
        editing,
        abortEdit,
      ]
    );

    const handleKeyUp: KeyboardEventHandler = useCallback(
      (evt) => {
        if (isKeyHotkey('escape', evt)) {
          evt.preventDefault();
          return;
        }

        showTyping();
        keyReleased();
      },
      [showTyping, keyReleased]
    );

    const handleCloseAutocomplete = useCallback(() => {
      closeSuggestions();
      ReactEditor.focus(editor);
    }, [editor, closeSuggestions]);

    // The room is left (see `leftRoom.ts`): the board above it still shows.
    const isLeft = () => !!fileDropContainerRef.current?.inert;

    const handleEmoticonSelect = (key: string, shortcode: string) => {
      if (isEditorLocked(editor) || isLeft()) return;
      editor.insertNode(createEmoticonElement(key, shortcode));
      moveCursor(editor);
    };

    // --- Mobile inline emoji board (Discord-style keyboard swap) ---
    // On touch the emoji/sticker board takes the soft keyboard's place inline in
    // the composer instead of opening as a popover/drawer over the UI. State is
    // lifted here so the toggle buttons (in `after`) and the inline panel (in
    // `bottom`) share it; desktop keeps the `PopOut` popover.
    const inlineEmoji = composerEdit; // == mobileOrTablet()
    const [emojiBoardTab, setEmojiBoardTab] = useState<EmojiBoardTab | undefined>();
    // True while a text field *inside* the board (its search box) is focused, so
    // the keyboard belongs to the board, not to a close transition.
    const [emojiSearchFocused, setEmojiSearchFocused] = useState(false);
    const { keyboardHeight, lastKeyboardHeight, viewportHeight } = useKeyboardHeight();
    // The composer box (not including the panel below it), measured so the
    // search-mode panel can be sized to the space above the keyboard.
    const [searchPanelHeight, setSearchPanelHeight] = useState(0);
    // While closing, keep the panel mounted until the keyboard has come up, so
    // the composer hands its space straight to the keyboard instead of dropping
    // to the bottom and bouncing back up.
    const closingEmojiRef = useRef(false);
    const closeFallbackRef = useRef<number>(undefined);

    const unmountEmojiBoard = useCallback(() => {
      closingEmojiRef.current = false;
      window.clearTimeout(closeFallbackRef.current);
      setEmojiSearchFocused(false);
      setEmojiBoardTab(undefined);
    }, []);

    // Android hardware back closes the inline panel.
    useModalHistoryClose(
      'room-input-emoji',
      unmountEmojiBoard,
      inlineEmoji && emojiBoardTab !== undefined
    );

    const handleStickerSelect = (
      mxc: string,
      shortcode: string,
      label: string,
      image?: PackImageReader
    ): boolean => {
      if (!canSend || isLeft()) return false;
      const reply = editing ? undefined : replyDraft;
      const content = buildStickerSend(
        { body: image?.body || label || shortcode, url: mxc, info: image?.info ?? {} },
        reply,
        ownUserId
      );
      const send = () => {
        sendMessage(content as Record<string, JsonValue>, reply, 'm.sticker');
        if (!editing) setReplyDraft(undefined);
      };
      const target = threadFor(reply);
      if (inlineEmoji && target && target !== threadRootId) {
        const view = sendView.current;
        navigateAfterModalHistory(() => {
          if (sendView.current !== view) return;
          unmountEmojiBoard();
          send();
        });
        return true;
      }
      send();
      return false;
    };

    const closeEmojiBoard = useCallback(() => {
      if (!inlineEmoji) {
        setEmojiBoardTab(undefined);
        // Refocus the composer only after React/Slate have committed the just-
        // picked emoji. Focusing synchronously here throws "Cannot resolve a
        // DOM node from Slate node: {"text":""}" because the empty text node
        // wrapping the freshly inserted void emoticon isn't in the DOM yet.
        // (Desktop closes the board on every pick, so this path runs each time.)
        requestAnimationFrame(() => ReactEditor.focus(editor));
        return;
      }
      // With a mouse or trackpad no keyboard comes to the screen.
      if (pointerInput() === 'mouse') {
        unmountEmojiBoard();
        requestAnimationFrame(() => ReactEditor.focus(editor));
        return;
      }
      // Raise the keyboard first, but keep the panel up until it actually
      // arrives (the effect below unmounts on keyboardHeight > 0). Fallback in
      // case focus can't raise the keyboard (then just collapse the panel).
      closingEmojiRef.current = true;
      ReactEditor.focus(editor);
      window.clearTimeout(closeFallbackRef.current);
      closeFallbackRef.current = window.setTimeout(unmountEmojiBoard, 500);
    }, [editor, inlineEmoji, unmountEmojiBoard]);

    // Finish a close once the keyboard has taken over the panel's space.
    useEffect(() => {
      if (closingEmojiRef.current && keyboardHeight > 0) unmountEmojiBoard();
    }, [keyboardHeight, unmountEmojiBoard]);

    // Escape on an attached keyboard closes the inline board, as it does the
    // desktop's, and does not read the room.
    useEffect(() => {
      if (!inlineEmoji || emojiBoardTab === undefined) return undefined;
      const onKeyDown = (evt: KeyboardEvent) => {
        if (!isKeyHotkey('escape', evt) || evt.isComposing || overlayOpen()) return;
        takeEscape(evt);
        unmountEmojiBoard();
        requestAnimationFrame(() => ReactEditor.focus(editor));
      };
      window.addEventListener('keydown', onKeyDown, true);
      return () => window.removeEventListener('keydown', onKeyDown, true);
    }, [editor, emojiBoardTab, inlineEmoji, unmountEmojiBoard]);

    // Clear any pending fallback timer on unmount.
    useEffect(() => () => window.clearTimeout(closeFallbackRef.current), []);

    // Tell the room view whether the inline board is up so it can hide the
    // read-receipt bar (which otherwise sits below the board and flashes on
    // resize).
    const inlineEmojiOpen = inlineEmoji && emojiBoardTab !== undefined;
    useEffect(() => {
      onInlineEmojiOpenChange?.(inlineEmojiOpen);
    }, [inlineEmojiOpen, onInlineEmojiOpenChange]);
    useEffect(() => () => onInlineEmojiOpenChange?.(false), [onInlineEmojiOpenChange]);

    const toggleInlineEmoji = useCallback(
      (nextTab: EmojiBoardTab) => {
        if (emojiBoardTab === nextTab) {
          closeEmojiBoard();
        } else {
          // The button press has already blurred the editor, so the keyboard
          // drops and the inline panel fills the space it leaves behind.
          closingEmojiRef.current = false;
          setEmojiBoardTab(nextTab);
        }
      },
      [emojiBoardTab, closeEmojiBoard]
    );

    // Tapping back into the input closes the panel — but via the keyboard
    // hand-off, since that tap is already raising the keyboard.
    const handleEditorFocus = useCallback(() => {
      // In an encrypted room, its key goes out while the user writes.
      if (canSend) prepareToEncrypt();
      if (inlineEmoji && emojiBoardTab !== undefined && !closingEmojiRef.current) {
        closingEmojiRef.current = true;
        window.clearTimeout(closeFallbackRef.current);
        closeFallbackRef.current = window.setTimeout(unmountEmojiBoard, 500);
      }
    }, [canSend, inlineEmoji, emojiBoardTab, unmountEmojiBoard, prepareToEncrypt]);

    // The board's own search box gaining/losing focus: when it's focused the
    // keyboard should sit *below* the board (both visible), so the panel keeps
    // its full height instead of collapsing for the keyboard.
    const handleEmojiPanelFocus = useCallback((evt: React.FocusEvent) => {
      if ((evt.target as HTMLElement).tagName === 'INPUT') setEmojiSearchFocused(true);
    }, []);
    const handleEmojiPanelBlur = useCallback((evt: React.FocusEvent) => {
      if ((evt.target as HTMLElement).tagName === 'INPUT') setEmojiSearchFocused(false);
    }, []);

    // While the search box is focused, keep it focused (and the keyboard up)
    // when tapping anything in the board that isn't itself a text field — the
    // tab switch, the category sidebar, or an emoji to insert. Canceling the
    // default focus shift on those presses stops them stealing the search focus.
    const handleEmojiPanelMouseDown = useCallback(
      (evt: React.MouseEvent) => {
        if (!emojiSearchFocused) return;
        const target = evt.target as HTMLElement;
        if (!target.closest('input, textarea, [contenteditable="true"]')) {
          evt.preventDefault();
        }
      },
      [emojiSearchFocused]
    );

    // While searching, the keyboard sits below the board, so the board must fit
    // in the space above it — otherwise the keyboard clips its bottom. Size it to
    // the visible viewport minus the composer's own (intrinsic) height and a
    // reserve for the room header + read-receipt bar. We use the composer's
    // offsetHeight, not its on-screen position: the panel pushes the composer up,
    // so a position-based measure would feed back on itself and overshoot.
    const recomputeSearchPanelHeight = useCallback(() => {
      const composer = composerRef.current;
      if (!composer || !emojiSearchFocused) return;
      // 80 ≈ room header + read-receipt bar.
      const gap = viewportHeight - composer.offsetHeight - 80;
      setSearchPanelHeight(Math.max(160, Math.round(gap)));
    }, [emojiSearchFocused, viewportHeight]);

    // Recompute on entering search / viewport change…
    useLayoutEffect(() => {
      if (inlineEmoji && emojiSearchFocused && emojiBoardTab !== undefined) {
        recomputeSearchPanelHeight();
      }
    }, [inlineEmoji, emojiSearchFocused, emojiBoardTab, recomputeSearchPanelHeight]);

    // …and whenever the composer itself resizes (e.g. the formatting toolbar is
    // toggled open after the board is already up — its extra height would
    // otherwise let the keyboard clip the board again).
    useElementSizeObserver(
      useCallback(() => composerRef.current, []),
      recomputeSearchPanelHeight
    );

    // Height rules:
    // - search focused → fit above the keyboard (measured gap), so it isn't clipped;
    // - keyboard still on screen (open/close hand-off) → 0, so it never overflows up;
    // - otherwise → the measured keyboard height (board takes the keyboard's place).
    let emojiPanelHeight = lastKeyboardHeight;
    if (emojiSearchFocused) emojiPanelHeight = searchPanelHeight || lastKeyboardHeight;
    else if (keyboardHeight > 0) emojiPanelHeight = 0;

    // While searching, switching tab via these buttons must not blur the search
    // box (which would drop the keyboard). Cancel the focus shift in that case;
    // otherwise (opening the board from typing) the blur is wanted.
    const handleEmojiBtnMouseDown = useCallback(
      (evt: React.MouseEvent) => {
        if (emojiSearchFocused) evt.preventDefault();
      },
      [emojiSearchFocused]
    );

    const renderEmojiButtons = (onSelect: (tab: EmojiBoardTab) => void) => (
      <>
        {!hideStickerBtn && (
          <IconButton
            aria-label="Stickers"
            disabled={!showsSend}
            aria-pressed={emojiBoardTab === EmojiBoardTab.Sticker}
            onMouseDown={handleEmojiBtnMouseDown}
            onClick={() => onSelect(EmojiBoardTab.Sticker)}
            variant="SurfaceVariant"
            size="300"
            radii="300"
          >
            <Icon src={Icons.Sticker} filled={emojiBoardTab === EmojiBoardTab.Sticker} />
          </IconButton>
        )}
        <IconButton
          ref={emojiBtnRef}
          aria-label="Emoji"
          disabled={!showsSend}
          aria-pressed={hideStickerBtn ? !!emojiBoardTab : emojiBoardTab === EmojiBoardTab.Emoji}
          onMouseDown={handleEmojiBtnMouseDown}
          onClick={() => onSelect(EmojiBoardTab.Emoji)}
          variant="SurfaceVariant"
          size="300"
          radii="300"
        >
          <Icon
            src={Icons.Smile}
            filled={hideStickerBtn ? !!emojiBoardTab : emojiBoardTab === EmojiBoardTab.Emoji}
          />
        </IconButton>
      </>
    );

    const renderEmojiBoard = (boardInline: boolean) => (
      <EmojiBoard
        tab={emojiBoardTab}
        onTabChange={setEmojiBoardTab}
        roomId={roomId}
        returnFocusOnDeactivate={false}
        onEmojiSelect={handleEmoticonSelect}
        onCustomEmojiSelect={handleEmoticonSelect}
        onStickerSelect={handleStickerSelect}
        requestClose={closeEmojiBoard}
        inline={boardInline}
      />
    );

    return (
      <div ref={ref} data-room-composer>
        {/* The board floats up from where it stands: above the cards, which it would cover. */}
        {canSend && selectedFiles.length > 0 && (
          <UploadBoard
            header={
              <UploadBoardHeader
                open={uploadBoard}
                onToggle={() => setUploadBoard(!uploadBoard)}
                uploadFamilyObserverAtom={uploadFamilyObserverAtom}
                onCancel={handleCancelUpload}
                onClickSend={submit}
                // In edit mode `submit` would run the edit branch and leave the
                // staged files behind. The files send once edit mode is left.
                sendDisabled={editing}
              />
            }
          >
            {uploadBoard && (
              <Scroll ref={uploadBoardScrollRef} size="300" hideTrack visibility="Hover">
                <UploadBoardContent>
                  {selectedFiles.map((fileItem, index) => (
                    <UploadCardRenderer
                      key={fileItem.id}
                      index={index}
                      count={selectedFiles.length}
                      onMove={handleMoveUpload}
                      isEncrypted={!!fileItem.encInfo}
                      fileItem={fileItem}
                      setMetadata={handleFileMetadata}
                      onRemove={handleRemoveUpload}
                      onToggleCompression={toggleCompressionVariant}
                      onRescueCompression={rescueCompression}
                    />
                  ))}
                </UploadBoardContent>
              </Scroll>
            )}
          </UploadBoard>
        )}
        {canSend && (
          <RoomOutboxTray
            roomId={roomId}
            threadRootId={threadRootId}
            onRestoreEntry={restoreCancelledEntry}
            draftOf={draftOfEntry}
            openDraft={draftId}
            openDraftBusy={wordsInBox || editing}
            onCardsChanged={onOutboxCardsChanged}
          />
        )}
        <Overlay
          open={dropZoneVisible}
          backdrop={<OverlayBackdrop />}
          style={{ pointerEvents: 'none' }}
        >
          <OverlayCenter>
            <Dialog variant="Primary">
              <Box
                direction="Column"
                justifyContent="Center"
                alignItems="Center"
                gap="500"
                style={{ padding: toRem(60) }}
              >
                <Icon size="600" src={Icons.File} />
                <Text size="H4" align="Center">
                  {`Drop Files in "${nameInWords(roomName || 'Room')}"`}
                </Text>
                <Text align="Center">Drop files here or select files from your device.</Text>
              </Box>
            </Dialog>
          </OverlayCenter>
        </Overlay>
        {autocompleteQuery?.prefix === AutocompletePrefix.RoomMention && (
          <RoomMentionAutocomplete
            roomId={roomId}
            editor={editor}
            query={autocompleteQuery}
            requestClose={handleCloseAutocomplete}
          />
        )}
        {autocompleteQuery?.prefix === AutocompletePrefix.UserMention && (
          <UserMentionAutocomplete
            roomId={roomId}
            editor={editor}
            query={autocompleteQuery}
            requestClose={handleCloseAutocomplete}
          />
        )}
        {pollDialog !== undefined && (
          <PollCreateDialog
            roomId={roomId}
            focus={focus}
            showHidden={showHidden}
            question={pollDialog}
            onClose={() => setPollDialog(undefined)}
            // A poll made in a thread goes to the room, not to what is shown.
            onSent={focus.t === 'thread' ? undefined : () => onSent?.()}
          />
        )}
        {autocompleteQuery?.prefix === AutocompletePrefix.Command && (
          <CommandAutocomplete
            roomId={roomId}
            editor={editor}
            query={autocompleteQuery}
            requestClose={handleCloseAutocomplete}
          />
        )}
        {autocompleteQuery?.prefix === AutocompletePrefix.Emoticon && (
          <EmoticonAutocomplete
            roomId={roomId}
            editor={editor}
            query={autocompleteQuery}
            requestClose={handleCloseAutocomplete}
          />
        )}
        <CustomEditor
          readOnly={editing && editSaving}
          ref={composerRef}
          editableName="RoomInput"
          editor={editor}
          placeholder={showsSend ? 'Send a message...' : 'Write a draft...'}
          onChange={handleEditorChange}
          onBeforeWrite={onBeforeWrite}
          onWritten={handleWritten}
          onKeyDown={handleKeyDown}
          onKeyUp={handleKeyUp}
          onPaste={handlePaste}
          before={
            <RoomInputAddButton
              disabled={!showsSend || editing}
              onPickFile={() => pickFile('*')}
              onPickPhoto={() => pickFile('image/*,video/*')}
              onCreatePoll={showsPoll ? () => setPollDialog('') : undefined}
            />
          }
          top={
            <>
              <DownloadToasts />
              <NoticeToasts />
              <ReplacedLine roomId={roomId} />
              {editWaitsIn === draftId && !editing && (
                <Box
                  alignItems="Center"
                  gap="200"
                  data-testid="edit-waits"
                  style={{ padding: `${config.space.S200} ${config.space.S300} 0` }}
                >
                  <Icon src={Icons.Pencil} size="50" />
                  <Text size="T300">Unsaved changes</Text>
                  <Chip
                    // What is written in the box keeps the keyboard until then.
                    onMouseDown={(evt: React.MouseEvent) => evt.preventDefault()}
                    onClick={onContinueEdit}
                    variant="SurfaceVariant"
                    radii="Pill"
                    outlined
                  >
                    <Text size="B300">Resume editing</Text>
                  </Chip>
                </Box>
              )}
              {editing ? (
                <div>
                  <Box
                    alignItems="Center"
                    gap="300"
                    style={{ padding: `${config.space.S200} ${config.space.S300} 0` }}
                  >
                    {/* Once the edit is on its way it cannot be taken back,
                        so it cannot be cancelled either. */}
                    <IconButton
                      onClick={abortEdit}
                      disabled={editHandedOver}
                      variant="SurfaceVariant"
                      size="300"
                      radii="300"
                      aria-label="Cancel editing"
                    >
                      <Icon src={Icons.Cross} size="50" />
                    </IconButton>
                    <Box direction="Row" gap="200" alignItems="Center">
                      <Icon src={Icons.Pencil} size="50" />
                      <Text size="T300">{editSaving ? 'Saving edit…' : 'Editing Message'}</Text>
                    </Box>
                  </Box>
                </div>
              ) : (
                replyDraft && (
                  <div>
                    <Box
                      alignItems="Center"
                      gap="300"
                      style={{ padding: `${config.space.S200} ${config.space.S300} 0` }}
                    >
                      <IconButton
                        onClick={() => setReplyDraft(undefined)}
                        variant="SurfaceVariant"
                        size="300"
                        radii="300"
                        aria-label="Cancel reply"
                      >
                        <Icon src={Icons.Cross} size="50" />
                      </IconButton>
                      <Box direction="Row" gap="200" alignItems="Center">
                        {replyDraft.threadRoot && <ThreadIndicator />}
                        <ReplyLayout
                          userColor={replyUsernameColor}
                          userId={
                            replyMember?.nameAmbiguous && !replyIgnored ? replyUserID : undefined
                          }
                          username={
                            <Text size="T300" truncate>
                              <b>
                                {replyUserID && !replyIgnored
                                  ? memberName(replyMember, replyUserID)
                                  : 'Reply'}
                              </b>
                            </Text>
                          }
                        >
                          <Text size="T300" truncate dir="auto">
                            {(() => {
                              if (replyIgnored) return 'Message unavailable';
                              return hasSpoiler(replyDraft.formattedBody)
                                ? scaleSystemEmojiWithSpoilers(replyDraft.formattedBody)
                                : trimReplyFromBody(replyDraft.body);
                            })()}
                          </Text>
                        </ReplyLayout>
                      </Box>
                    </Box>
                  </div>
                )
              )}
            </>
          }
          after={
            <>
              {!mobileScreen && !hideStickerBtn && showsPoll && (
                <IconButton
                  variant="SurfaceVariant"
                  size="300"
                  radii="300"
                  aria-label="Poll"
                  disabled={editing}
                  // Same keyboard/focus preservation as the other composer
                  // buttons: don't let the trigger blur the Slate input.
                  onMouseDown={(evt: React.MouseEvent) => evt.preventDefault()}
                  onClick={() => setPollDialog('')}
                >
                  <Icon src={Icons.OrderList} />
                </IconButton>
              )}
              <IconButton
                variant="SurfaceVariant"
                size="300"
                radii="300"
                aria-label="Formatting"
                aria-expanded={toolbar}
                // Keep the soft keyboard up when toggling the formatting bar:
                // cancel the default focus shift so the Slate input never blurs
                // (same trick as the toolbar's own buttons in Toolbar.tsx).
                onMouseDown={(evt: React.MouseEvent) => evt.preventDefault()}
                onClick={() => setToolbar(!toolbar)}
              >
                <Icon src={toolbar ? Icons.AlphabetUnderline : Icons.Alphabet} />
              </IconButton>
              {inlineEmoji ? (
                renderEmojiButtons(toggleInlineEmoji)
              ) : (
                <PopOut
                  wideSheet
                  offset={16}
                  alignOffset={-44}
                  position="Top"
                  align="End"
                  anchor={
                    emojiBoardTab === undefined
                      ? undefined
                      : emojiBtnRef.current?.getBoundingClientRect() ?? undefined
                  }
                  content={renderEmojiBoard(false)}
                >
                  {renderEmojiButtons(setEmojiBoardTab)}
                </PopOut>
              )}
              <IconButton
                onClick={submit}
                aria-label="Send"
                // `aria-disabled` rather than `disabled`: a real `disabled`
                // suppresses mouse events, which would kill the `onMouseDown`
                // preventDefault below and let the Android soft keyboard close.
                aria-disabled={!showsSend || editSaving}
                // Keep the soft keyboard up after sending so you can fire off
                // several messages without re-tapping the field (Discord-style).
                onMouseDown={(evt: React.MouseEvent) => evt.preventDefault()}
                variant="SurfaceVariant"
                size="300"
                radii="300"
              >
                <Icon src={Icons.Send} />
              </IconButton>
            </>
          }
          onFocus={handleEditorFocus}
          focusOnInlineVoidTap={!inlineEmojiOpen}
          bottom={
            toolbar && (
              <div>
                <Line variant="SurfaceVariant" size="300" />
                <Toolbar editing={editing} />
              </div>
            )
          }
        />
        {inlineEmoji && emojiBoardTab !== undefined && (
          // Focus-management container for the inline board (not an interactive
          // control itself); the handlers only guard the search box's focus.
          // eslint-disable-next-line jsx-a11y/no-static-element-interactions
          <div
            onFocus={handleEmojiPanelFocus}
            onBlur={handleEmojiPanelBlur}
            onMouseDown={handleEmojiPanelMouseDown}
            // Host panel that takes the soft keyboard's place. Rendered OUTSIDE
            // the bordered composer box (so it can't clip its border or hide the
            // read-receipt bar) and full-bleed past the composer's horizontal
            // padding to match the keyboard.
            style={{
              height: emojiPanelHeight,
              marginLeft: `-${config.space.S400}`,
              marginRight: `-${config.space.S400}`,
              display: 'flex',
              overflow: 'hidden',
              transition: 'height 120ms ease-out',
            }}
          >
            {renderEmojiBoard(true)}
          </div>
        )}
        {compressionDialog}
      </div>
    );
  }
);
