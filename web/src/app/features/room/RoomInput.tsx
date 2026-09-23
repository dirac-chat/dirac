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
import { useAtom, useAtomValue, useSetAtom } from 'jotai';
import { isKeyHotkey } from 'is-hotkey';
import { EventType, IContent, MsgType, RelationType, Room } from 'matrix-js-sdk';
import { RoomMessageEventContent, StickerEventContent } from 'matrix-js-sdk/lib/@types/events';
import { ReactEditor } from 'slate-react';
import { Transforms, Editor, Descendant, Node, Range } from 'slate';
import {
  Box,
  Dialog,
  Icon,
  IconButton,
  Icons,
  Line,
  Overlay,
  OverlayBackdrop,
  OverlayCenter,
  Scroll,
  Text,
  color,
  config,
  toRem,
} from 'folds';
import { monitorForElements } from '@atlaskit/pragmatic-drag-and-drop/element/adapter';
import { extractClosestEdge } from '@atlaskit/pragmatic-drag-and-drop-hitbox/closest-edge';
import { PackImageReader } from '../../plugins/custom-emoji';

import { useMatrixClient } from '../../hooks/useMatrixClient';
import {
  CustomEditor,
  Toolbar,
  toMatrixCustomHTML,
  toPlainText,
  AUTOCOMPLETE_PREFIXES,
  AutocompletePrefix,
  AutocompleteQuery,
  getAutocompleteQuery,
  getPrevWorldRange,
  resetEditor,
  RoomMentionAutocomplete,
  UserMentionAutocomplete,
  EmoticonAutocomplete,
  createEmoticonElement,
  moveCursor,
  resetEditorHistory,
  customHtmlEqualsPlainText,
  trimCustomHtml,
  isEmptyEditor,
  getBeginCommand,
  trimCommand,
  getMentions,
} from '../../components/editor';
import { EmojiBoard, EmojiBoardTab } from '../../components/emoji-board';
import { useKeyboardHeight } from '../../hooks/useKeyboardHeight';
import { useModalHistoryClose } from '../../hooks/useModalHistoryClose';
import { DownloadToasts } from './DownloadToasts';
import { NoticeToasts } from './NoticeToasts';
import { TUploadContent, getMxIdLocalPart } from '../../utils/matrix';
import { useTypingStatusUpdater } from '../../hooks/useTypingStatusUpdater';
import { useFilePicker } from '../../hooks/useFilePicker';
import { useFilePasteHandler } from '../../hooks/useFilePasteHandler';
import { useFileDropZone } from '../../hooks/useFileDrop';
import {
  TUploadCaption,
  TUploadItem,
  TUploadMetadata,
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
import { useSetting } from '../../state/hooks/settings';
import { settingsAtom } from '../../state/settings';
import { getMemberDisplayName, getMentionContent, trimReplyFromBody } from '../../utils/room';
import { scaleSystemEmojiWithSpoilers } from '../../plugins/react-custom-html-parser';
import { CommandAutocomplete } from './CommandAutocomplete';
import { getMessageEditContent, getMessageEditInitialValue } from './message/messageEdit';
import { getMessageEditKey, sendMessageEdit } from './message/sendMessageEdit';
import { Command, SHRUG, TABLEFLIP, UNFLIP, useCommands } from '../../hooks/useCommands';
import { PollCreateDialog } from '../../components/poll-create/PollCreateDialog';
import { RoomInputAddButton } from './RoomInputAddButton';
import { mobileOrTablet } from '../../utils/user-agent';
import { useElementSizeObserver } from '../../hooks/useElementSizeObserver';
import { ReplyLayout, ThreadIndicator } from '../../components/message';
import { roomToParentsAtom } from '../../state/room/roomToParents';
import { useImagePackRooms } from '../../hooks/useImagePackRooms';
import { usePowerLevelsContext } from '../../hooks/usePowerLevels';
import { AnimatedThumbnailWorkerClient } from '../../workers/AnimatedThumbnailWorkerClient';
import {
  inspectAnimatedImageFile,
  shouldAttemptAnimatedThumbnailPreparation,
} from '../../utils/media/animatedImage';
import colorMXID from '../../../util/colorMXID';
import { useIsDirectRoom } from '../../hooks/useRoom';
import { useAccessiblePowerTagColors, useGetMemberPowerTag } from '../../hooks/useMemberPowerTag';
import { useRoomCreators } from '../../hooks/useRoomCreators';
import { useTheme } from '../../hooks/useTheme';
import { useRoomCreatorsTag } from '../../hooks/useRoomCreatorsTag';
import { usePowerLevelTags } from '../../hooks/usePowerLevelTags';
import { useComposingCheck } from '../../hooks/useComposingCheck';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { AnimatedThumbnailPrepResult } from '../../utils/media/animatedThumbnailTypes';
import { PopOut } from '../../components/popout';
import { usePushNotice } from '../../hooks/useNotice';
import { useConnected, useConnectionState } from '../../state/hooks/connectionState';
import {
  MediaOutboxEntry,
  createOutboxEntry,
  outboxAtom,
  persistMediaEntry,
  persistTextSend,
  registerOutboxThumbnailClient,
} from '../../state/outbox';
import { RoomOutboxTray } from '../outbox';
import { textToDraft } from '../share/stageShare';
import { useMediaConfig } from '../../hooks/useMediaConfig';
import { perfMark } from '../../perf/perf';

// Sends are fire-and-forget by design (the composer frees on submit, never on
// completion), so every send promise needs a terminal handler or the rejection
// goes unhandled. There is no toast: the SDK has already flipped the local echo
// to NOT_SENT and the failed timeline row carries the Retry/Delete affordances.
const logSendError = (error: unknown) => {
  console.error('[RoomInput] Failed to send event:', error);
};

interface RoomInputProps {
  editor: Editor;
  fileDropContainerRef: RefObject<HTMLElement>;
  roomId: string;
  room: Room;
  threadRootId?: string;
  onThreadSent?: (threadRootId: string) => void;
  editId?: string;
  setEditId?: (editId?: string) => void;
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
      room,
      threadRootId,
      onThreadSent,
      editId,
      setEditId,
      onInlineEmojiOpenChange,
    },
    ref
  ) => {
    const mx = useMatrixClient();
    const [enterForNewline] = useSetting(settingsAtom, 'enterForNewline');
    const [isMarkdown] = useSetting(settingsAtom, 'isMarkdown');
    const [hideActivity] = useSetting(settingsAtom, 'hideActivity');
    const [legacyUsernameColor] = useSetting(settingsAtom, 'legacyUsernameColor');
    const direct = useIsDirectRoom();
    const commands = useCommands(mx, room);
    const emojiBtnRef = useRef<HTMLButtonElement>(null);
    const roomToParents = useAtomValue(roomToParentsAtom);
    const powerLevels = usePowerLevelsContext();
    const creators = useRoomCreators(room);
    const pushNotice = usePushNotice();
    const connected = useConnected();
    // Same atom as `connected`; read separately to tell "the device has no
    // network" apart from "the device is online but sync is down".
    const { offline } = useConnectionState();

    const [msgDraft, setMsgDraft] = useAtom(roomIdToMsgDraftAtomFamily(roomId));
    const [replyDraft, setReplyDraft] = useAtom(roomIdToReplyDraftAtomFamily(roomId));
    const [showPollDialog, setShowPollDialog] = useState(false);
    const mobileScreen = useScreenSizeContext() === ScreenSize.Mobile;
    const replyUserID = replyDraft?.userId;

    // On touch the message is edited in-place in this composer (Discord-style),
    // not in a separate drawer/inline editor. `editId` is owned by RoomView and
    // shared with the timeline; desktop keeps its inline editor and ignores this.
    const composerEdit = mobileOrTablet();
    const editMEvent = composerEdit && editId ? room.findEventById(editId) : undefined;
    const editing = !!editMEvent;
    const editSaveController = useRef<AbortController>();
    const [editSaving, setEditSaving] = useState(false);
    const cancelEdit = useCallback(() => {
      editSaveController.current?.abort();
      setEditId?.(undefined);
    }, [setEditId]);
    useEffect(() => () => editSaveController.current?.abort(), []);

    const powerLevelTags = usePowerLevelTags(room, powerLevels);
    const creatorsTag = useRoomCreatorsTag();
    const getMemberPowerTag = useGetMemberPowerTag(room, creators, powerLevels);
    const theme = useTheme();
    const accessibleTagColors = useAccessiblePowerTagColors(
      theme.kind,
      creatorsTag,
      powerLevelTags
    );

    const replyPowerTag = replyUserID ? getMemberPowerTag(replyUserID) : undefined;
    const replyPowerColor = replyPowerTag?.color
      ? accessibleTagColors.get(replyPowerTag.color)
      : undefined;
    const replyUsernameColor =
      legacyUsernameColor || direct ? colorMXID(replyUserID ?? '') : replyPowerColor;

    const [uploadBoard, setUploadBoard] = useState(true);
    const [selectedFiles, setSelectedFiles] = useAtom(roomIdToUploadItemsAtomFamily(roomId));
    const selectedFilesRef = useRef(selectedFiles);
    const animatedThumbnailClientRef = useRef<AnimatedThumbnailWorkerClient>();
    const initializedAnimatedUploadsRef = useRef(new Set<string>());
    const uploadFamilyObserverAtom = createUploadFamilyObserverAtom(
      roomUploadAtomFamily,
      selectedFiles.map((f) => f.file)
    );
    const setOutbox = useSetAtom(outboxAtom);
    // Same limit (and same `>=` comparison) the upload card uses for its
    // `fileSizeExceeded` error and "Compress to send" rescue.
    const mediaConfig = useMediaConfig();
    const maxUploadSize = mediaConfig['m.upload.size'] || Infinity;

    const imagePackRooms: Room[] = useImagePackRooms(roomId, roomToParents);

    const [toolbar, setToolbar] = useSetting(settingsAtom, 'editorToolbar');
    const [autocompleteQuery, setAutocompleteQuery] =
      useState<AutocompleteQuery<AutocompletePrefix>>();

    const sendTypingStatus = useTypingStatusUpdater(mx, roomId);

    // In an encrypted room the first send pays for creating the Megolm session
    // and Olm sessions to every member device (measured ~6 s vs ~0.8 s for later
    // sends) because the SDK does that work lazily inside `sendMessage`. Kick it
    // off as soon as the user engages the composer so it overlaps with typing.
    // Once per room is enough: the SDK keeps the session across calls. Skipped
    // while offline so the one-shot is not burned on a warm-up that cannot reach
    // /keys/query. Fire-and-forget; never let it touch the input path.
    const encryptionPreparedRef = useRef(false);
    useEffect(() => {
      encryptionPreparedRef.current = false;
    }, [room]);
    const prepareToEncrypt = useCallback(() => {
      if (encryptionPreparedRef.current) return;
      if (!connected) return;
      encryptionPreparedRef.current = true;
      try {
        if (room.hasEncryptionStateEvent()) mx.getCrypto()?.prepareToEncrypt(room);
      } catch {
        // Best-effort warm-up; the real send reports its own errors.
      }
    }, [mx, room, connected]);

    const replaceUploadItem = useCallback(
      (itemId: string, replace: (item: TUploadItem) => TUploadItem) => {
        const current = selectedFilesRef.current.find((item) => item.id === itemId);
        if (!current) return;
        setSelectedFiles({
          type: 'REPLACE',
          item: current,
          replacement: replace(current),
        });
      },
      [setSelectedFiles]
    );

    const {
      buildItems: buildUploadItems,
      toggleVariant: toggleCompressionVariant,
      rescue: rescueCompression,
      dialog: compressionDialog,
    } = useImageCompression({
      room,
      selectedFiles,
      selectedFilesRef,
      replaceUploadItem,
    });

    const handleFiles = useCallback(
      async (files: File[]) => {
        setUploadBoard(true);
        const fileItems = await buildUploadItems(files);
        setSelectedFiles({
          type: 'PUT',
          item: fileItems,
        });
      },
      [setSelectedFiles, buildUploadItems]
    );
    const pickFile = useFilePicker(handleFiles, true);
    const handlePaste = useFilePasteHandler(handleFiles);
    const dropZoneVisible = useFileDropZone(fileDropContainerRef, handleFiles);
    const [hideStickerBtn, setHideStickerBtn] = useState(document.body.clientWidth < 500);

    const isComposing = useComposingCheck();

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

    useElementSizeObserver(
      useCallback(() => document.body, []),
      useCallback((width) => setHideStickerBtn(width < 500), [])
    );

    useEffect(() => {
      selectedFilesRef.current = selectedFiles;
    }, [selectedFiles]);

    // The board lists files in send order, top to bottom — the same order they
    // will take in the timeline right above it — so a new file is appended at
    // the bottom, nearest the composer. A plain overflow container keeps the
    // viewport where it was (and Chrome's scroll anchoring pins it to the cards
    // already in view), so once the list overflows a new file would land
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

    // The draft atom is a hand-off, not a live mirror: consume it into the
    // editor and clear it, so text staged while we're mounted (e.g. an Android
    // share) is inserted exactly once and the stager may append to a non-empty
    // atom without duplicating what already reached the editor.
    useEffect(() => {
      if (msgDraft.length === 0) return;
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
    }, [editor, msgDraft, setMsgDraft]);

    // Swap the editor between the in-progress draft and the message being edited.
    // Entering edit stashes the draft and loads the message body; leaving edit
    // (save, cancel or the message vanishing) restores the stashed draft.
    const editStateRef = useRef<{ editId?: string; stashed: Descendant[] | null }>({
      stashed: null,
    });
    const editIdRef = useRef(editId);
    editIdRef.current = editId;
    useEffect(() => {
      if (!composerEdit) return;
      const state = editStateRef.current;
      const activeEditId = editMEvent ? getMessageEditKey(editMEvent) : undefined;
      if (activeEditId !== state.editId) {
        editSaveController.current?.abort();
        editSaveController.current = undefined;
        setEditSaving(false);
      }

      const replaceEditorContent = (value: Descendant[]) => {
        Transforms.select(editor, {
          anchor: Editor.start(editor, []),
          focus: Editor.end(editor, []),
        });
        editor.insertFragment(value);
        moveCursor(editor);
      };

      if (activeEditId && activeEditId !== state.editId && editMEvent) {
        if (state.editId === undefined) {
          state.stashed = isEmptyEditor(editor)
            ? null
            : JSON.parse(JSON.stringify(editor.children));
        }
        state.editId = activeEditId;
        setReplyDraft(undefined);
        replaceEditorContent(getMessageEditInitialValue(room, editMEvent, isMarkdown));
      } else if (!activeEditId && state.editId !== undefined) {
        state.editId = undefined;
        if (state.stashed) {
          replaceEditorContent(state.stashed);
        } else {
          resetEditor(editor);
        }
        state.stashed = null;
      }
    }, [composerEdit, editId, editMEvent, editor, room, isMarkdown, setReplyDraft]);

    // Editing is transient — switching main/thread cancels it (matches the old
    // per-timeline edit state that reset on thread change).
    useEffect(() => {
      if (editIdRef.current) setEditId?.(undefined);
    }, [threadRootId, setEditId]);

    useEffect(
      () => () => {
        // When unmounting mid-edit, persist the stashed draft, not the edit body.
        const editingNow = composerEdit && editIdRef.current;
        const currentDraft = isEmptyEditor(editor)
          ? []
          : JSON.parse(JSON.stringify(editor.children));
        const draftToSave = editingNow ? editStateRef.current.stashed ?? [] : currentDraft;
        setMsgDraft(draftToSave);
        resetEditor(editor);
        resetEditorHistory(editor);
      },
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [roomId, editor, setMsgDraft]
    );

    useEffect(
      () => () => {
        animatedThumbnailClientRef.current?.terminate();
        initializedAnimatedUploadsRef.current.clear();
      },
      []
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

          if (shouldAttempt && selectedFilesRef.current.some((item) => item.id === fileItem.id)) {
            animatedThumbnailClientRef.current?.start(fileItem.id, fileItem.originalFile);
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
    }, [selectedFiles, replaceUploadItem]);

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
          initializedAnimatedUploadsRef.current.delete(item.id);
          animatedThumbnailClientRef.current?.cancel(item.id);
          animatedThumbnailClientRef.current?.forget(item.id);
          roomUploadAtomFamily.remove(item.file);
        });
      },
      [setSelectedFiles]
    );

    const handleCancelUpload = (uploads: Upload[]) => {
      uploads.forEach((upload) => {
        if (upload.status === UploadStatus.Loading) {
          mx.cancelUpload(upload.promise);
        }
      });
      handleRemoveUpload(uploads.map((upload) => upload.file));
    };

    const ensureThreadExists = useCallback(
      (targetThreadId?: string) => {
        if (!targetThreadId || room.getThread(targetThreadId)) return;
        const rootEvent = room.findEventById(targetThreadId);
        if (!rootEvent) return;
        room.createThread(targetThreadId, rootEvent, [], false);
      },
      [room]
    );

    // Cheap undo for a cancelled outbox entry: the message text and the reply
    // it was answering come back to the composer, but only if nothing has been
    // typed since (plain text only — the formatting died with the entry).
    const restoreCancelledEntry = useCallback(
      // Media only — the tray hands this callback to the media cards alone. A
      // restored text card's Delete drops the entry outright: its content is a
      // built event, not a composer snapshot, and the user chose to lose it.
      (entry: MediaOutboxEntry) => {
        if (!isEmptyEditor(editor)) return;
        // Never clobber a reply the user has picked in the meantime.
        if (entry.replyTo && !replyDraft) setReplyDraft(entry.replyTo);
        const text = entry.caption?.body;
        if (!text) return;
        Transforms.select(editor, {
          anchor: Editor.start(editor, []),
          focus: Editor.end(editor, []),
        });
        editor.insertFragment(textToDraft(text));
        moveCursor(editor);
      },
      [editor, replyDraft, setReplyDraft]
    );

    const submit = useCallback(() => {
      // Offline: a pure no-op. Nothing is consumed — not the editor text, not
      // the staged uploads, not the reply draft — so the message survives
      // untouched until the connection is back. Drafting stays fully usable.
      if (!connected) return;

      if (composerEdit && editMEvent) {
        if (editSaveController.current) return;
        const submittedValue = editor.children;
        const content = getMessageEditContent(mx, room, roomId, editMEvent, editor, isMarkdown);
        if (!content) {
          cancelEdit();
          sendTypingStatus(false);
          return;
        }
        const controller = new AbortController();
        editSaveController.current = controller;
        setEditSaving(true);
        sendMessageEdit(mx, room, editMEvent, content, controller.signal)
          .then(() => {
            // A late completion must not close a different edit or consume a
            // new draft after the user cancelled this one.
            if (!controller.signal.aborted && editor.children === submittedValue) {
              setEditId?.(undefined);
              sendTypingStatus(false);
            }
          })
          .catch((error) => {
            if (controller.signal.aborted) return;
            logSendError(error);
            pushNotice('Failed to send edit', 'error');
          })
          .finally(() => {
            if (editSaveController.current === controller) {
              editSaveController.current = undefined;
              if (!controller.signal.aborted) setEditSaving(false);
            }
          });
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
      let msgType = MsgType.Text;
      const hasFiles = selectedFilesRef.current.length > 0;

      // Two staging states block the hand-off to the outbox, and both are a
      // pure no-op exactly like the offline gate above — nothing is consumed,
      // so the text, the files and the reply all survive untouched:
      //
      // - a compression-held item: its `file` is still the plaintext,
      //   unconverted staging blob (encryption/HEIC→JPEG only happen when the
      //   hold resolves, in `useImageCompression.activateVariant`), so
      //   enqueueing it would ship plaintext into an E2E room and bypass HEIC
      //   conversion. The card is showing why, and it resolves in ≲seconds.
      // - an oversize item: the card's "Compress to send" rescue is the way
      //   out, and it only exists while the item is still staged.
      //
      // Both predicates mirror `UploadCardRenderer`'s own refusal to start an
      // upload (`status === Idle && !fileSizeExceeded && !held`).
      if (
        hasFiles &&
        selectedFilesRef.current.some(
          (item) => item.compression?.held === true || item.file.size >= maxUploadSize
        )
      ) {
        return;
      }

      const threadId =
        replyDraft?.relation?.rel_type === RelationType.Thread
          ? replyDraft.relation.event_id
          : threadRootId;

      // Hand the staged files (and the composer text folded onto the first one)
      // to the outbox, which owns uploading, content building and sending from
      // here on. Everything below is synchronous, so the composer is free the
      // instant the user hits send — including while uploads are still running.
      const enqueueAttachments = (caption?: TUploadCaption) => {
        const items = selectedFilesRef.current;
        if (items.length === 0) return;
        const entry = createOutboxEntry({
          roomId,
          threadId,
          items,
          caption,
          replyTo: replyDraft,
        });
        registerOutboxThumbnailClient(entry.id, animatedThumbnailClientRef.current);
        setOutbox({ type: 'ADD', entry });
        // Crash journal (spec §5.2), fire-and-forget: the atom stays the source
        // of truth for this session and the record only matters if we never get
        // as far as issuing the sends.
        persistMediaEntry(mx, entry);
        // Ownership hand-off, deliberately not `handleRemoveUpload`: the entry
        // still needs these files' upload atoms (adopting an upload the board
        // already started) and their animated-thumbnail jobs, so neither may be
        // torn down here. The manager releases them when the entry leaves.
        selectedFilesRef.current = [];
        setSelectedFiles({ type: 'DELETE', item: items });
        items.forEach((item) => initializedAnimatedUploadsRef.current.delete(item.id));
        if (threadId && threadId !== threadRootId) {
          ensureThreadExists(threadId);
          onThreadSent?.(threadId);
        }
      };

      // A slash-command is text-shaped and never folds into an attachment: send
      // any attached files as bare media and let the command run on its own.
      if (commandName && hasFiles) {
        enqueueAttachments();
        // The reply relation left with the files (as it did before the outbox),
        // so the draft is consumed even on the command paths that return early.
        setReplyDraft(undefined);
      }

      if (commandName) {
        plainText = trimCommand(commandName, plainText);
        customHtml = trimCommand(commandName, customHtml);
      }
      if (commandName === Command.Me) {
        msgType = MsgType.Emote;
      } else if (commandName === Command.Notice) {
        msgType = MsgType.Notice;
      } else if (commandName === Command.Shrug) {
        plainText = `${SHRUG} ${plainText}`;
        customHtml = `${SHRUG} ${customHtml}`;
      } else if (commandName === Command.TableFlip) {
        plainText = `${TABLEFLIP} ${plainText}`;
        customHtml = `${TABLEFLIP} ${customHtml}`;
      } else if (commandName === Command.UnFlip) {
        plainText = `${UNFLIP} ${plainText}`;
        customHtml = `${UNFLIP} ${customHtml}`;
      } else if (commandName === Command.Poll) {
        setShowPollDialog(true);
        resetEditor(editor);
        resetEditorHistory(editor);
        sendTypingStatus(false);
        return;
      } else if (commandName) {
        const commandContent = commands[commandName as Command];
        if (commandContent) {
          commandContent.exe(plainText);
        }
        resetEditor(editor);
        resetEditorHistory(editor);
        sendTypingStatus(false);
        return;
      }

      // No command: a message with attachments hands its text to the outbox,
      // which sends it as a caption on a single file or as its own text event
      // after two or more (see `buildOutboxSendContents`). Either way the text
      // travels with the entry, so it lives and dies with its media — you never
      // get the message text without the files it belongs to.
      if (!commandName && hasFiles) {
        let caption: TUploadCaption | undefined;
        if (plainText !== '') {
          const captionMentions = getMentions(mx, roomId, editor);
          if (replyDraft && replyDraft.userId !== mx.getUserId()) {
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
        enqueueAttachments(caption);
        resetEditor(editor);
        resetEditorHistory(editor);
        setReplyDraft(undefined);
        sendTypingStatus(false);
        return;
      }

      if (plainText === '') return;

      const body = plainText;
      const formattedBody = customHtml;
      const mentionData = getMentions(mx, roomId, editor);

      const content: IContent = {
        msgtype: msgType,
        body,
      };

      if (replyDraft && replyDraft.userId !== mx.getUserId()) {
        mentionData.users.add(replyDraft.userId);
      }

      const mMentions = getMentionContent(Array.from(mentionData.users), mentionData.room);
      content['m.mentions'] = mMentions;

      if (replyDraft || !customHtmlEqualsPlainText(formattedBody, body)) {
        content.format = 'org.matrix.custom.html';
        content.formatted_body = formattedBody;
      }
      if (replyDraft) {
        content['m.relates_to'] = {
          'm.in_reply_to': {
            event_id: replyDraft.eventId,
          },
        };
      }
      // Own the txn id so the send can be journaled and, after a crash, resent
      // under the same id — the homeserver dedupes by (device, txnId), so a
      // retry of a send that did reach it cannot double-post (spec §4.1).
      const txnId = mx.makeTxnId();
      perfMark('send:submit');
      persistTextSend(mx, { txnId, roomId, threadId, content });
      if (threadId) {
        mx.sendMessage(roomId, threadId, content as RoomMessageEventContent, txnId).catch(
          logSendError
        );
      } else {
        mx.sendMessage(roomId, content as RoomMessageEventContent, txnId).catch(logSendError);
      }
      const targetThreadId = threadId;
      if (targetThreadId && targetThreadId !== threadRootId) {
        ensureThreadExists(targetThreadId);
        onThreadSent?.(targetThreadId);
      }
      resetEditor(editor);
      resetEditorHistory(editor);
      setReplyDraft(undefined);
      sendTypingStatus(false);
    }, [
      mx,
      roomId,
      editor,
      replyDraft,
      sendTypingStatus,
      setReplyDraft,
      isMarkdown,
      commands,
      threadRootId,
      ensureThreadExists,
      onThreadSent,
      composerEdit,
      editMEvent,
      cancelEdit,
      room,
      setEditId,
      setSelectedFiles,
      setOutbox,
      pushNotice,
      connected,
      maxUploadSize,
    ]);

    const handleKeyDown: KeyboardEventHandler = useCallback(
      (evt) => {
        if (
          (isKeyHotkey('mod+enter', evt) || (!enterForNewline && isKeyHotkey('enter', evt))) &&
          !isComposing(evt)
        ) {
          evt.preventDefault();
          submit();
        }
        if (isKeyHotkey('escape', evt)) {
          evt.preventDefault();
          if (autocompleteQuery) {
            setAutocompleteQuery(undefined);
            return;
          }
          if (editing) {
            cancelEdit();
            return;
          }
          setReplyDraft(undefined);
        }
      },
      [submit, setReplyDraft, enterForNewline, autocompleteQuery, isComposing, editing, cancelEdit]
    );

    const handleKeyUp: KeyboardEventHandler = useCallback(
      (evt) => {
        if (isKeyHotkey('escape', evt)) {
          evt.preventDefault();
          return;
        }

        prepareToEncrypt();
        if (!hideActivity) {
          sendTypingStatus(!isEmptyEditor(editor));
        }

        const prevWordRange = getPrevWorldRange(editor);
        const query = prevWordRange
          ? getAutocompleteQuery<AutocompletePrefix>(editor, prevWordRange, AUTOCOMPLETE_PREFIXES)
          : undefined;
        setAutocompleteQuery(query);
      },
      [editor, sendTypingStatus, hideActivity, prepareToEncrypt]
    );

    const handleCloseAutocomplete = useCallback(() => {
      setAutocompleteQuery(undefined);
      ReactEditor.focus(editor);
    }, [editor]);

    const handleEmoticonSelect = (key: string, shortcode: string) => {
      editor.insertNode(createEmoticonElement(key, shortcode));
      moveCursor(editor);
    };

    const handleStickerSelect = (
      mxc: string,
      shortcode: string,
      label: string,
      image?: PackImageReader
    ) => {
      if (!connected) return;
      const content: IContent = {
        body: image?.body || label || shortcode,
        url: mxc,
        info: image?.info ?? {},
      };
      // Same reply / thread shape as a text send in `submit`.
      if (replyDraft) {
        content['m.relates_to'] = {
          'm.in_reply_to': {
            event_id: replyDraft.eventId,
          },
        };
        content['m.mentions'] = getMentionContent(
          replyDraft.userId !== mx.getUserId() ? [replyDraft.userId] : [],
          false
        );
      }
      const threadId =
        replyDraft?.relation?.rel_type === RelationType.Thread
          ? replyDraft.relation.event_id
          : threadRootId;
      const txnId = mx.makeTxnId();
      persistTextSend(mx, { txnId, roomId, threadId, content, eventType: EventType.Sticker });
      mx.sendEvent(
        roomId,
        threadId ?? null,
        EventType.Sticker,
        content as StickerEventContent,
        txnId
      ).catch(logSendError);
      if (threadId && threadId !== threadRootId) {
        ensureThreadExists(threadId);
        onThreadSent?.(threadId);
      }
      setReplyDraft(undefined);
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
    const composerRef = useRef<HTMLDivElement>(null);
    const [searchPanelHeight, setSearchPanelHeight] = useState(0);
    // While closing, keep the panel mounted until the keyboard has come up, so
    // the composer hands its space straight to the keyboard instead of dropping
    // to the bottom and bouncing back up.
    const closingEmojiRef = useRef(false);
    const closeFallbackRef = useRef<number>();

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
      prepareToEncrypt();
      if (inlineEmoji && emojiBoardTab !== undefined && !closingEmojiRef.current) {
        closingEmojiRef.current = true;
        window.clearTimeout(closeFallbackRef.current);
        closeFallbackRef.current = window.setTimeout(unmountEmojiBoard, 500);
      }
    }, [inlineEmoji, emojiBoardTab, unmountEmojiBoard, prepareToEncrypt]);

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
    // tab switch, the category sidebar, or an emoji to insert. Cancelling the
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
        imagePackRooms={imagePackRooms}
        returnFocusOnDeactivate={false}
        onEmojiSelect={handleEmoticonSelect}
        onCustomEmojiSelect={handleEmoticonSelect}
        onStickerSelect={handleStickerSelect}
        requestClose={closeEmojiBoard}
        inline={boardInline}
      />
    );

    return (
      <div ref={ref}>
        <RoomOutboxTray
          roomId={roomId}
          threadRootId={threadRootId}
          onRestoreEntry={restoreCancelledEntry}
        />
        {selectedFiles.length > 0 && (
          <UploadBoard
            header={
              <UploadBoardHeader
                open={uploadBoard}
                onToggle={() => setUploadBoard(!uploadBoard)}
                uploadFamilyObserverAtom={uploadFamilyObserverAtom}
                onCancel={handleCancelUpload}
                onClickSend={submit}
                // Offline `submit` is a no-op; in edit mode it would run the
                // edit branch and leave the staged files behind entirely. The
                // files send normally once edit mode is left.
                sendDisabled={!connected || editing}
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
                  {`Drop Files in "${room?.name || 'Room'}"`}
                </Text>
                <Text align="Center">Drag and drop files here or click for selection dialog</Text>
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
            room={room}
            editor={editor}
            query={autocompleteQuery}
            requestClose={handleCloseAutocomplete}
          />
        )}
        {autocompleteQuery?.prefix === AutocompletePrefix.Emoticon && (
          <EmoticonAutocomplete
            imagePackRooms={imagePackRooms}
            editor={editor}
            query={autocompleteQuery}
            requestClose={handleCloseAutocomplete}
          />
        )}
        {autocompleteQuery?.prefix === AutocompletePrefix.Command && (
          <CommandAutocomplete
            room={room}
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
          placeholder="Send a message..."
          onKeyDown={handleKeyDown}
          onKeyUp={handleKeyUp}
          onPaste={handlePaste}
          top={
            <>
              <DownloadToasts />
              <NoticeToasts />
              {!connected && (
                // Sits in the same in-flow banner slot as the reply/edit
                // headers, so the timeline's composer-resize observer re-pins
                // it to the bottom exactly as it does for those.
                <div>
                  <Box
                    alignItems="Center"
                    gap="200"
                    style={{ padding: `${config.space.S200} ${config.space.S300} 0` }}
                  >
                    <Icon style={{ color: color.Warning.Main }} src={Icons.Warning} size="50" />
                    <Text style={{ color: color.Warning.Main }} size="T200">
                      {offline
                        ? // No network on the device: nothing is retrying yet.
                          'Offline — will reconnect'
                        : // Online, but sync is erroring/reconnecting — the
                          // SyncStatus banner is showing its own state too.
                          'Connection lost — reconnecting…'}
                    </Text>
                  </Box>
                </div>
              )}
              {editing ? (
                <div>
                  <Box
                    alignItems="Center"
                    gap="300"
                    style={{ padding: `${config.space.S200} ${config.space.S300} 0` }}
                  >
                    <IconButton
                      onClick={cancelEdit}
                      variant="SurfaceVariant"
                      size="300"
                      radii="300"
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
                      >
                        <Icon src={Icons.Cross} size="50" />
                      </IconButton>
                      <Box direction="Row" gap="200" alignItems="Center">
                        {replyDraft.relation?.rel_type === RelationType.Thread && (
                          <ThreadIndicator />
                        )}
                        <ReplyLayout
                          userColor={replyUsernameColor}
                          username={
                            <Text size="T300" truncate>
                              <b>
                                {getMemberDisplayName(room, replyDraft.userId) ??
                                  getMxIdLocalPart(replyDraft.userId) ??
                                  replyDraft.userId}
                              </b>
                            </Text>
                          }
                        >
                          <Text size="T300" truncate>
                            {replyDraft.formattedBody?.includes('data-mx-spoiler')
                              ? scaleSystemEmojiWithSpoilers(replyDraft.formattedBody)
                              : trimReplyFromBody(replyDraft.body)}
                          </Text>
                        </ReplyLayout>
                      </Box>
                    </Box>
                  </div>
                )
              )}
            </>
          }
          before={
            <RoomInputAddButton
              disabled={editing}
              onPickFile={() => pickFile('*')}
              onPickPhoto={() => pickFile('image/*,video/*')}
              onCreatePoll={() => setShowPollDialog(true)}
            />
          }
          after={
            <>
              {!mobileScreen && (
                <IconButton
                  variant="SurfaceVariant"
                  size="300"
                  radii="300"
                  disabled={editing}
                  // Same keyboard/focus preservation as the other composer
                  // buttons: don't let the trigger blur the Slate input.
                  onMouseDown={(evt: React.MouseEvent) => evt.preventDefault()}
                  onClick={() => setShowPollDialog(true)}
                >
                  <Icon src={Icons.OrderList} />
                </IconButton>
              )}
              <IconButton
                variant="SurfaceVariant"
                size="300"
                radii="300"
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
                // `aria-disabled` rather than `disabled`: a real `disabled`
                // suppresses mouse events, which would kill the `onMouseDown`
                // preventDefault below and let the Android soft keyboard close.
                // folds styles `[aria-disabled=true]` exactly like `[disabled]`,
                // and `submit` is already a no-op while offline.
                aria-disabled={!connected || editSaving}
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
                <Toolbar />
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
            //
            // Height rules:
            // - search focused: keep full height so the board rides *above* the
            //   keyboard (both visible) for typing a query;
            // - otherwise, 0 while the keyboard is still on screen (a close
            //   hand-off, or an open while it's still dismissing) so the board
            //   never overflows up the screen, then the measured keyboard height
            //   once the keyboard is gone.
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
        {showPollDialog && (
          <PollCreateDialog roomId={roomId} mx={mx} onClose={() => setShowPollDialog(false)} />
        )}
        {compressionDialog}
      </div>
    );
  }
);
