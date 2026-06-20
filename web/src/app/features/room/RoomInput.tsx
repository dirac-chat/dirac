import React, {
  KeyboardEventHandler,
  RefObject,
  forwardRef,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import { useAtom, useAtomValue } from 'jotai';
import { isKeyHotkey } from 'is-hotkey';
import {
  EventType,
  IContent,
  MsgType,
  RelationType,
  Room,
  RoomMessageEventContent,
} from 'matrix-js-sdk';
import { ReactEditor } from 'slate-react';
import { Transforms, Editor, Descendant } from 'slate';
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
  config,
  toRem,
} from 'folds';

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
import { UseStateProvider } from '../../components/UseStateProvider';
import { DownloadToasts } from './DownloadToasts';
import {
  TUploadContent,
  encryptFile,
  getImageInfo,
  getMxIdLocalPart,
  mxcUrlToHttp,
} from '../../utils/matrix';
import { useTypingStatusUpdater } from '../../hooks/useTypingStatusUpdater';
import { useFilePicker } from '../../hooks/useFilePicker';
import { useFilePasteHandler } from '../../hooks/useFilePasteHandler';
import { useFileDropZone } from '../../hooks/useFileDrop';
import {
  TUploadItem,
  TUploadMetadata,
  roomIdToMsgDraftAtomFamily,
  roomIdToReplyDraftAtomFamily,
  roomIdToUploadItemsAtomFamily,
  roomUploadAtomFamily,
} from '../../state/room/roomInputDrafts';
import { UploadCardRenderer } from '../../components/upload-card';
import {
  UploadBoard,
  UploadBoardContent,
  UploadBoardHeader,
  UploadBoardImperativeHandlers,
} from '../../components/upload-board';
import {
  Upload,
  UploadStatus,
  UploadSuccess,
  createUploadFamilyObserverAtom,
} from '../../state/upload';
import { getImageUrlBlob, loadImageElement } from '../../utils/dom';
import { safeFile } from '../../utils/mimeTypes';
import { fulfilledPromiseSettledResult } from '../../utils/common';
import { useSetting } from '../../state/hooks/settings';
import { settingsAtom } from '../../state/settings';
import {
  getAudioMsgContent,
  getFileMsgContent,
  getImageMsgContent,
  getVideoMsgContent,
} from './msgContent';
import { getMemberDisplayName, getMentionContent, trimReplyFromBody } from '../../utils/room';
import { CommandAutocomplete } from './CommandAutocomplete';
import { getMessageEditContent, getMessageEditInitialValue } from './message/messageEdit';
import { Command, SHRUG, TABLEFLIP, UNFLIP, useCommands } from '../../hooks/useCommands';
import { PollCreateDialog } from '../../components/poll-create/PollCreateDialog';
import { mobileOrTablet } from '../../utils/user-agent';
import { useElementSizeObserver } from '../../hooks/useElementSizeObserver';
import { ReplyLayout, ThreadIndicator } from '../../components/message';
import { roomToParentsAtom } from '../../state/room/roomToParents';
import { useMediaAuthentication } from '../../hooks/useMediaAuthentication';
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
import { AnimatedThumbnailPrepResult } from '../../utils/media/animatedThumbnailTypes';
import { PopOut } from '../../components/popout';

interface RoomInputProps {
  editor: Editor;
  fileDropContainerRef: RefObject<HTMLElement>;
  roomId: string;
  room: Room;
  threadRootId?: string;
  onThreadSent?: (threadRootId: string) => void;
  editId?: string;
  setEditId?: (editId?: string) => void;
}
export const RoomInput = forwardRef<HTMLDivElement, RoomInputProps>(
  (
    { editor, fileDropContainerRef, roomId, room, threadRootId, onThreadSent, editId, setEditId },
    ref
  ) => {
    const mx = useMatrixClient();
    const useAuthentication = useMediaAuthentication();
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

    const [msgDraft, setMsgDraft] = useAtom(roomIdToMsgDraftAtomFamily(roomId));
    const [replyDraft, setReplyDraft] = useAtom(roomIdToReplyDraftAtomFamily(roomId));
    const [showPollDialog, setShowPollDialog] = useState(false);
    const replyUserID = replyDraft?.userId;

    // On touch the message is edited in-place in this composer (Discord-style),
    // not in a separate drawer/inline editor. `editId` is owned by RoomView and
    // shared with the timeline; desktop keeps its inline editor and ignores this.
    const composerEdit = mobileOrTablet();
    const editMEvent = composerEdit && editId ? room.findEventById(editId) : undefined;
    const editing = !!editMEvent;
    const cancelEdit = useCallback(() => setEditId?.(undefined), [setEditId]);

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
    const uploadBoardHandlers = useRef<UploadBoardImperativeHandlers>();

    const imagePackRooms: Room[] = useImagePackRooms(roomId, roomToParents);

    const [toolbar, setToolbar] = useSetting(settingsAtom, 'editorToolbar');
    const [autocompleteQuery, setAutocompleteQuery] =
      useState<AutocompleteQuery<AutocompletePrefix>>();

    const sendTypingStatus = useTypingStatusUpdater(mx, roomId);

    const handleFiles = useCallback(
      async (files: File[]) => {
        setUploadBoard(true);
        const safeFiles = files.map(safeFile);
        const fileItems: TUploadItem[] = [];

        if (room.hasEncryptionStateEvent()) {
          const encryptFiles = fulfilledPromiseSettledResult(
            await Promise.allSettled(safeFiles.map((f) => encryptFile(f)))
          );
          encryptFiles.forEach((ef) =>
            fileItems.push({
              id: window.crypto.randomUUID(),
              ...ef,
              metadata: {
                markedAsSpoiler: false,
              },
              animatedThumbnail: {
                status: 'idle',
              },
            })
          );
        } else {
          safeFiles.forEach((f) =>
            fileItems.push({
              id: window.crypto.randomUUID(),
              file: f,
              originalFile: f,
              encInfo: undefined,
              metadata: {
                markedAsSpoiler: false,
              },
              animatedThumbnail: {
                status: 'idle',
              },
            })
          );
        }
        setSelectedFiles({
          type: 'PUT',
          item: fileItems,
        });
      },
      [setSelectedFiles, room]
    );
    const pickFile = useFilePicker(handleFiles, true);
    const handlePaste = useFilePasteHandler(handleFiles);
    const dropZoneVisible = useFileDropZone(fileDropContainerRef, handleFiles);
    const [hideStickerBtn, setHideStickerBtn] = useState(document.body.clientWidth < 500);

    const isComposing = useComposingCheck();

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

    useEffect(() => {
      Transforms.insertFragment(editor, msgDraft);
    }, [editor, msgDraft]);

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
      const activeEditId = editMEvent ? editId : undefined;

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
        const draftToSave = editingNow
          ? editStateRef.current.stashed ?? []
          : isEmptyEditor(editor)
          ? []
          : JSON.parse(JSON.stringify(editor.children));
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

    const handleSendUpload = async (uploads: UploadSuccess[]) => {
      const contentsPromises = uploads.map(async (upload) => {
        const fileItem = selectedFilesRef.current.find((f) => f.file === upload.file);
        if (!fileItem) throw new Error('Broken upload');

        if (fileItem.file.type.startsWith('image')) {
          return getImageMsgContent(mx, fileItem, upload.mxc, animatedThumbnailClientRef.current);
        }
        if (fileItem.file.type.startsWith('video')) {
          return getVideoMsgContent(mx, fileItem, upload.mxc);
        }
        if (fileItem.file.type.startsWith('audio')) {
          return getAudioMsgContent(fileItem, upload.mxc);
        }
        return getFileMsgContent(fileItem, upload.mxc);
      });
      const contents = fulfilledPromiseSettledResult(await Promise.allSettled(contentsPromises));
      handleRemoveUpload(uploads.map((upload) => upload.file));
      const threadId =
        replyDraft?.relation?.rel_type === RelationType.Thread
          ? replyDraft.relation.event_id
          : threadRootId;
      contents.forEach((baseContent, index) => {
        const content = { ...baseContent };
        // Attach reply relation to the first file only
        if (index === 0 && replyDraft) {
          content['m.relates_to'] = {
            'm.in_reply_to': {
              event_id: replyDraft.eventId,
            },
          };
          if (replyDraft.userId !== mx.getUserId()) {
            content['m.mentions'] = getMentionContent([replyDraft.userId], false);
          }
        }
        if (threadId) {
          mx.sendMessage(roomId, threadId, content as RoomMessageEventContent);
        } else {
          mx.sendMessage(roomId, content as RoomMessageEventContent);
        }
      });
      const targetThreadId = threadId;
      if (targetThreadId && targetThreadId !== threadRootId) {
        ensureThreadExists(targetThreadId);
        onThreadSent?.(targetThreadId);
      }
      if (replyDraft) setReplyDraft(undefined);
    };

    const submit = useCallback(() => {
      if (composerEdit && editMEvent) {
        const content = getMessageEditContent(mx, room, roomId, editMEvent, editor, isMarkdown);
        if (content) {
          mx.sendMessage(roomId, content as RoomMessageEventContent);
        }
        // Leaving edit mode restores the stashed draft via the edit effect.
        setEditId?.(undefined);
        sendTypingStatus(false);
        return;
      }

      uploadBoardHandlers.current?.handleSend();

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
      const threadId =
        replyDraft?.relation?.rel_type === RelationType.Thread
          ? replyDraft.relation.event_id
          : threadRootId;
      if (replyDraft) {
        content['m.relates_to'] = {
          'm.in_reply_to': {
            event_id: replyDraft.eventId,
          },
        };
      }
      if (threadId) {
        mx.sendMessage(roomId, threadId, content as RoomMessageEventContent);
      } else {
        mx.sendMessage(roomId, content as RoomMessageEventContent);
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
      room,
      setEditId,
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

        if (!hideActivity) {
          sendTypingStatus(!isEmptyEditor(editor));
        }

        const prevWordRange = getPrevWorldRange(editor);
        const query = prevWordRange
          ? getAutocompleteQuery<AutocompletePrefix>(editor, prevWordRange, AUTOCOMPLETE_PREFIXES)
          : undefined;
        setAutocompleteQuery(query);
      },
      [editor, sendTypingStatus, hideActivity]
    );

    const handleCloseAutocomplete = useCallback(() => {
      setAutocompleteQuery(undefined);
      ReactEditor.focus(editor);
    }, [editor]);

    const handleEmoticonSelect = (key: string, shortcode: string) => {
      editor.insertNode(createEmoticonElement(key, shortcode));
      moveCursor(editor);
    };

    const handleStickerSelect = async (mxc: string, shortcode: string, label: string) => {
      const stickerUrl = mxcUrlToHttp(mx, mxc, useAuthentication);
      if (!stickerUrl) return;

      const info = await getImageInfo(
        await loadImageElement(stickerUrl),
        await getImageUrlBlob(stickerUrl)
      );

      mx.sendEvent(roomId, EventType.Sticker, {
        body: label,
        url: mxc,
        info,
      });
    };

    return (
      <div ref={ref}>
        {selectedFiles.length > 0 && (
          <UploadBoard
            header={
              <UploadBoardHeader
                open={uploadBoard}
                onToggle={() => setUploadBoard(!uploadBoard)}
                uploadFamilyObserverAtom={uploadFamilyObserverAtom}
                onSend={handleSendUpload}
                imperativeHandlerRef={uploadBoardHandlers}
                onCancel={handleCancelUpload}
              />
            }
          >
            {uploadBoard && (
              <Scroll size="300" hideTrack visibility="Hover">
                <UploadBoardContent>
                  {Array.from(selectedFiles)
                    .reverse()
                    .map((fileItem, index) => (
                      <UploadCardRenderer
                        // eslint-disable-next-line react/no-array-index-key
                        key={index}
                        isEncrypted={!!fileItem.encInfo}
                        fileItem={fileItem}
                        setMetadata={handleFileMetadata}
                        onRemove={handleRemoveUpload}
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
          editableName="RoomInput"
          editor={editor}
          placeholder="Send a message..."
          onKeyDown={handleKeyDown}
          onKeyUp={handleKeyUp}
          onPaste={handlePaste}
          top={
            <>
              <DownloadToasts />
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
                    <Text size="T300">Editing Message</Text>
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
                      {replyDraft.relation?.rel_type === RelationType.Thread && <ThreadIndicator />}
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
                          {trimReplyFromBody(replyDraft.body)}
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
            <IconButton
              onClick={() => pickFile('*')}
              disabled={editing}
              variant="SurfaceVariant"
              size="300"
              radii="300"
              // Keep the soft keyboard / editor focus when opening the file
              // picker, so it returns after picking instead of staying gone.
              onMouseDown={(evt: React.MouseEvent) => evt.preventDefault()}
            >
              <Icon src={Icons.PlusCircle} />
            </IconButton>
          }
          after={
            <>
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
              <UseStateProvider initial={undefined}>
                {(emojiBoardTab: EmojiBoardTab | undefined, setEmojiBoardTab) => (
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
                    content={
                      <EmojiBoard
                        tab={emojiBoardTab}
                        onTabChange={setEmojiBoardTab}
                        imagePackRooms={imagePackRooms}
                        returnFocusOnDeactivate={false}
                        onEmojiSelect={handleEmoticonSelect}
                        onCustomEmojiSelect={handleEmoticonSelect}
                        onStickerSelect={handleStickerSelect}
                        requestClose={() => {
                          setEmojiBoardTab((t) => {
                            if (t) {
                              if (!mobileOrTablet()) ReactEditor.focus(editor);
                              return undefined;
                            }
                            return t;
                          });
                        }}
                      />
                    }
                  >
                    {!hideStickerBtn && (
                      <IconButton
                        aria-pressed={emojiBoardTab === EmojiBoardTab.Sticker}
                        onClick={() => setEmojiBoardTab(EmojiBoardTab.Sticker)}
                        variant="SurfaceVariant"
                        size="300"
                        radii="300"
                      >
                        <Icon
                          src={Icons.Sticker}
                          filled={emojiBoardTab === EmojiBoardTab.Sticker}
                        />
                      </IconButton>
                    )}
                    <IconButton
                      ref={emojiBtnRef}
                      aria-pressed={
                        hideStickerBtn ? !!emojiBoardTab : emojiBoardTab === EmojiBoardTab.Emoji
                      }
                      onClick={() => setEmojiBoardTab(EmojiBoardTab.Emoji)}
                      variant="SurfaceVariant"
                      size="300"
                      radii="300"
                    >
                      <Icon
                        src={Icons.Smile}
                        filled={
                          hideStickerBtn ? !!emojiBoardTab : emojiBoardTab === EmojiBoardTab.Emoji
                        }
                      />
                    </IconButton>
                  </PopOut>
                )}
              </UseStateProvider>
              <IconButton
                onClick={submit}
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
          bottom={
            toolbar && (
              <div>
                <Line variant="SurfaceVariant" size="300" />
                <Toolbar />
              </div>
            )
          }
        />
        {showPollDialog && (
          <PollCreateDialog roomId={roomId} mx={mx} onClose={() => setShowPollDialog(false)} />
        )}
      </div>
    );
  }
);
