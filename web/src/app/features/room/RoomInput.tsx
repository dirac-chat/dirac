import React, {
  KeyboardEvent,
  RefObject,
  forwardRef,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { useAtom, useAtomValue } from 'jotai';
import { Line } from 'folds';
import type { Editor } from 'slate';
import { ReactEditor } from 'slate-react';
import { useAccount, useRetainStream, useSignIn } from '../../../backend/hooks';
import type { EventItem, Focus } from '../../../backend/protocol.gen';
import { CustomEditor, Toolbar, isBoxEmpty } from '../../components/editor';
import { EmojiBoard } from '../../components/emoji-board';
import { PollCreateDialog } from '../../components/poll-create/PollCreateDialog';
import { useCanStartPoll } from '../../components/poll-create/pollPermission';
import { PopOut } from '../../components/popout';
import { FileBoard } from '../../components/upload-card/FileBoard';
import { uploadLimitOf } from '../../components/upload-card/fileLines';
import { useCommands } from '../../hooks/useCommands';
import { useFileDropZone } from '../../hooks/useFileDrop';
import { useFilePasteHandler } from '../../hooks/useFilePasteHandler';
import { useMediaConfig } from '../../hooks/useMediaConfig';
import { navigateAfterModalHistory } from '../../hooks/useModalHistoryClose';
import { usePrepareToEncrypt } from '../../hooks/usePrepareToEncrypt';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { useTypingNotice } from '../../hooks/useTypingNotice';
import type { PackImageReader } from '../../plugins/custom-emoji';
import { useSetting } from '../../state/preferences';
import {
  boxInUseAtomFamily,
  draftKey,
  filesBeingReadAtomFamily,
  roomIdToReplyDraftAtomFamily,
  type TUploadItem,
} from '../../state/room/roomInputDrafts';
import { selectFile } from '../../utils/dom';
import { mobileOrTablet } from '../../utils/user-agent';
import { RoomOutboxTray } from '../outbox/RoomOutboxTray';
import { ReplacedLine } from '../replaced-identity';
import { DownloadToasts } from './DownloadToasts';
import { NoticeToasts } from './NoticeToasts';
import { RoomInputAddButton } from './RoomInputAddButton';
import { BoxButtons } from './composer/BoxButtons';
import { DropLayer } from './composer/DropLayer';
import { EditBar, EditWaits } from './composer/EditBar';
import { ReplyBar } from './composer/ReplyBar';
import { Suggestions } from './composer/Suggestions';
import { useBoardItems } from './composer/boardItems';
import * as css from './composer/composer.css';
import { inlineBoardHeight } from './composer/inlineBoardHeight';
import { threadOfReply } from './composer/outgoing';
import { filesComingBackAtomFamily, waitingSendAtomFamily } from './composer/readFiles';
import { useBoxEdit } from './composer/useBoxEdit';
import { useBoxKeys } from './composer/useBoxKeys';
import { useBoxSize } from './composer/useBoxSize';
import { useBoxWords } from './composer/useBoxWords';
import { useEmojiBoard } from './composer/useEmojiBoard';
import { useGivenFiles } from './composer/useGivenFiles';
import { useMovingPictures } from './composer/useMovingPictures';
import { useSending } from './composer/useSending';
import { useSubmit } from './composer/useSubmit';
import { useTakeBack } from './composer/useTakeBack';
import { useWriting } from './composer/useWriting';
import { useImageCompression } from './useImageCompression';
import { useSuggestionQuery } from './useSuggestionQuery';

const LIVE: Focus = { t: 'live' };

type RoomInputProps = {
  editor: Editor;
  /** Where files can be dropped; `inert` while the room is left. */
  fileDropContainerRef: RefObject<HTMLElement | null>;
  roomId: string;
  roomName: string;
  direct: boolean;
  showHidden: boolean;
  /** Whether the account may write here. Otherwise the box takes drafts only. */
  canSend: boolean;
  /** The message that is being edited: in the box where one touches the device, else in its row. */
  editItem?: EventItem;
  /** The timeline it was picked from, and whether that shows hidden events. */
  editFocus?: Focus;
  editShowHidden?: boolean;
  /** Names what the person looks at: the view and its address. */
  editScope: string;
  /** Without a message, the edit is over. */
  onEdit?: (item?: EventItem) => void;
  /** The draft key of the place in which an edit was left open. */
  editWaitsIn?: string;
  onContinueEdit?: () => void;
  /** The timeline that is written to. */
  sendFocus?: Focus;
  /** Something was sent, into this thread or into the room. */
  onSent?: (threadId?: string) => void;
  onOutboxCardsChanged?: () => void;
  onInlineEmojiOpenChange?: (open: boolean) => void;
  /** How high the box may grow, where it is less than usual. */
  maxHeight?: string;
};

/** Where one writes in a room: the message box, with the files and the messages on their way over it. */
export const RoomInput = forwardRef<HTMLDivElement, RoomInputProps>(
  (
    {
      editor,
      fileDropContainerRef,
      roomId,
      roomName,
      direct,
      showHidden,
      canSend,
      editItem: givenEdit,
      editFocus = LIVE,
      editShowHidden = showHidden,
      editScope,
      onEdit,
      editWaitsIn,
      onContinueEdit,
      sendFocus = LIVE,
      onSent,
      onOutboxCardsChanged,
      onInlineEmojiOpenChange,
      maxHeight,
    },
    ref
  ) => {
    const account = useAccount();
    const signIn = useSignIn();
    const threadRootId = sendFocus.t === 'thread' ? sendFocus.rootId : undefined;
    const draftId = draftKey(account, roomId, threadRootId, signIn);

    const [isMarkdown] = useSetting('markdown');
    const [isFormatting, setIsFormatting] = useSetting('formattingToolbar');
    const [activity] = useSetting('activity');
    const commands = useCommands(roomId);
    const limit = uploadLimitOf(useMediaConfig()['m.upload.size']);
    const isPhone = useScreenSizeContext() === ScreenSize.Mobile;
    const isTouch = mobileOrTablet();
    const editItem = isTouch ? givenEdit : undefined;
    // The people here, and who wrote last, are known by the first `@`.
    useRetainStream('members', { roomId }, account);
    useRetainStream('mentionRecency', { roomId }, account);

    const writing = useWriting(roomId, canSend);
    const isAllowed = writing === 'allowed';
    // Until it is known, the box looks as in any room.
    const canPoll = useCanStartPoll(roomId) || writing === 'opening';
    const isEditing = editItem !== undefined;

    const boxRef = useRef<HTMLDivElement>(null);
    const emojiRef = useRef<HTMLButtonElement>(null);
    const { isNarrow, height: boxHeight } = useBoxSize(boxRef);

    // --- The files ----------------------------------------------------------------

    const files = useBoardItems(draftId);
    const items = useAtomValue(files.itemsAtom);
    const reading = useAtomValue(filesBeingReadAtomFamily(draftId));
    const isComingBack = useAtomValue(filesComingBackAtomFamily(draftId)) > 0;
    const waitingSend = useAtomValue(waitingSendAtomFamily(draftId));

    /** The place whose board was closed: it is open in every place one comes to. */
    const [closedIn, setClosedIn] = useState<string>();
    if (closedIn !== undefined && closedIn !== draftId) setClosedIn(undefined);
    const openBoard = useCallback(() => setClosedIn(undefined), []);

    const moving = useMovingPictures(items, files);
    const { remove } = files;
    const { forget } = moving;
    const removeFiles = useCallback(
      (ids: string[]) => {
        forget(ids);
        remove(ids);
      },
      [forget, remove]
    );
    const compression = useImageCompression({
      selectedFiles: items,
      findItem: files.find,
      replaceUploadItem: files.change,
      removeItem: useCallback((id: string) => removeFiles([id]), [removeFiles]),
    });

    const give = useGivenFiles({
      draftId,
      isOpen: isAllowed,
      buildItems: compression.buildItems,
      onGiven: openBoard,
    });
    const latestGive = useRef(give);
    useLayoutEffect(() => {
      latestGive.current = give;
    });
    const pick = async (accept: string) => {
      const chosen = await selectFile(accept, true);
      // They are for the place in which the picker was opened.
      if (chosen) latestGive.current(Array.isArray(chosen) ? chosen : [chosen], [], draftId);
    };
    const isDragOver = useFileDropZone(fileDropContainerRef, give);
    const handlePaste = useFilePasteHandler(give, draftId);

    // --- The text -----------------------------------------------------------------

    // Before the words: it reads its text off the box, which these then empty.
    const edit = useBoxEdit({
      account,
      roomId,
      focus: editFocus,
      showHidden: editShowHidden,
      item: editItem,
      editor,
      draftId,
      isMarkdown,
      zoneRef: fileDropContainerRef,
      onDone: useCallback(() => onEdit?.(), [onEdit]),
    });
    const words = useBoxWords({ editor, draftId, editId: editItem?.id, editText: edit.text });
    const isInUse = useAtomValue(boxInUseAtomFamily(draftId));
    const suggestions = useSuggestionQuery(editor);
    const prepareToEncrypt = usePrepareToEncrypt(roomId);
    const tellTyping = useTypingNotice(roomId);

    // What was written elsewhere, or is over, is not being written any more.
    const writtenAt = useRef({ draftId, isEditing });
    useEffect(() => {
      const last = writtenAt.current;
      writtenAt.current = { draftId, isEditing };
      const isOver = last.isEditing && !isEditing;
      if (!activity || isOver || last.draftId !== draftId) tellTyping(false);
    }, [activity, draftId, isEditing, tellTyping]);

    const follow = (isWritten: boolean) => {
      const byPerson = words.changed() || isWritten;
      if (!byPerson) return;
      if (isEditing) edit.changed();
      if (!isAllowed) return;
      const isEmpty = isBoxEmpty(editor);
      if (activity) tellTyping(!isEmpty);
      if (!isEmpty) prepareToEncrypt();
    };
    // Who came to the box, or wrote, before that was allowed does so from now on.
    const goOnWriting = useEffectEvent(() => {
      const isWritten = words.isWritten();
      if (isWritten && activity) tellTyping(true);
      if (isWritten || ReactEditor.isFocused(editor)) prepareToEncrypt();
    });
    useEffect(() => {
      if (isAllowed) goOnWriting();
    }, [isAllowed, prepareToEncrypt]);
    const handleChange = () => {
      if (editor.operations.every(({ type }) => type === 'set_selection')) return;
      follow(false);
      suggestions.onTextChange();
    };
    const handleWritten = () => {
      follow(true);
      suggestions.onWritten();
    };
    const { close: closeQuery } = suggestions;
    const closeSuggestions = useCallback(() => {
      closeQuery();
      ReactEditor.focus(editor);
    }, [closeQuery, editor]);

    // --- What is answered ---------------------------------------------------------

    const [reply, setReply] = useAtom(roomIdToReplyDraftAtomFamily(draftId));
    const cancelReply = useCallback(() => setReply(undefined), [setReply]);
    const { takeBack, draftOf } = useTakeBack(account, roomId, threadRootId, signIn, openBoard);

    // --- Sending ------------------------------------------------------------------

    const [edits, setEdits] = useState({ of: editItem?.id, count: 0 });
    if (edits.of !== editItem?.id) setEdits({ of: editItem?.id, count: edits.count + 1 });
    const visit = JSON.stringify([draftId, editScope, edits.count]);
    const latestVisit = useRef<string>(undefined);
    useLayoutEffect(() => {
      latestVisit.current = visit;
      return () => {
        latestVisit.current = undefined;
      };
    }, [visit]);

    const [pollQuestion, setPollQuestion] = useState<string>();
    const { empty: emptyWords } = words;
    const { send, sendSticker } = useSending({
      editor,
      account,
      roomId,
      threadRootId,
      draftId,
      showHidden,
      isMarkdown,
      commands,
      canPoll,
      visit,
      onEmptied: useCallback(() => {
        emptyWords();
        tellTyping(false);
      }, [emptyWords, tellTyping]),
      onPoll: setPollQuestion,
      onEntryWithFiles: moving.handOver as (entryId: string, sent: TUploadItem[]) => void,
      onSent,
    });
    const submit = useSubmit({
      editor,
      draftId,
      writing,
      limit,
      isReading: reading.length > 0 || isComingBack,
      waitingSend,
      isEditing,
      onSaveEdit: () => {
        // Nothing is completed in a text that cannot be changed.
        closeQuery();
        edit.save();
      },
      onHeldBack: openBoard,
      onSend: send,
    });

    const handleBoxKey = useBoxKeys({
      editor,
      onSubmit: submit,
      onCloseSuggestions: closeSuggestions,
      onCancelEdit: isEditing ? edit.cancel : undefined,
      onCancelReply: reply ? cancelReply : undefined,
    });
    const handleKeyDown = (evt: KeyboardEvent) => {
      suggestions.onPress(evt);
      handleBoxKey(evt);
    };
    const handleKeyUp = (evt: KeyboardEvent) => {
      if (evt.key !== 'Escape') suggestions.onRelease();
    };

    // --- Emoji and stickers ---------------------------------------------------------

    const board = useEmojiBoard({
      editor,
      isInline: isTouch,
      buttonRef: emojiRef,
      zoneRef: fileDropContainerRef,
      onInlineOpenChange: onInlineEmojiOpenChange,
    });
    const takeSticker = (
      url: string,
      shortcode: string,
      label: string,
      image?: PackImageReader
    ): boolean => {
      if (!isAllowed || fileDropContainerRef.current?.inert) return false;
      const answered = isEditing ? undefined : reply;
      const sticker = { url, body: image?.body ?? (label || shortcode), info: image?.info ?? {} };
      const isLeaving = (threadOfReply(answered) ?? threadRootId) !== threadRootId;
      if (!isTouch || !isLeaving) {
        // Whoever edits a message stays where it is.
        sendSticker(sticker, answered, !isEditing);
        return false;
      }
      // The step of the board in the browser's history goes before the thread opens.
      navigateAfterModalHistory(() => {
        // Where it had no such step, nothing else has closed it.
        board.shut();
        if (latestVisit.current === visit) sendSticker(sticker, answered, true);
      });
      return true;
    };
    const emojiBoard = (
      <EmojiBoard
        tab={board.tab}
        onTabChange={board.setTab}
        roomId={roomId}
        inline={isTouch}
        returnFocusOnDeactivate={false}
        requestClose={board.close}
        onEmojiSelect={board.insert}
        onCustomEmojiSelect={board.insert}
        onStickerSelect={takeSticker}
      />
    );

    return (
      <div ref={ref} data-room-composer>
        {isAllowed && (
          <>
            <FileBoard
              items={items}
              reading={reading}
              isAwaited={waitingSend !== undefined}
              limit={limit}
              isOpen={closedIn === undefined}
              onOpenChange={(open) => setClosedIn(open ? undefined : draftId)}
              canSend={!isEditing}
              onSend={submit}
              onRemove={removeFiles}
              onMove={files.move}
              onCover={files.cover}
              onTurnCompression={compression.toggleVariant}
              onCompress={compression.rescue}
            />
            <RoomOutboxTray
              roomId={roomId}
              threadRootId={threadRootId}
              onRestoreEntry={takeBack}
              draftOf={draftOf}
              openDraft={draftId}
              // Files that come back after a reload are for what else was written here.
              openDraftBusy={isInUse || isComingBack}
              onCardsChanged={onOutboxCardsChanged}
            />
            <Suggestions
              roomId={roomId}
              editor={editor}
              query={suggestions.query}
              requestClose={closeSuggestions}
            />
          </>
        )}
        <CustomEditor
          ref={boxRef}
          editableName="RoomInput"
          editor={editor}
          initialValue={words.initial}
          maxHeight={maxHeight}
          placeholder={writing === 'drafts' ? 'Write a draft...' : 'Send a message...'}
          readOnly={edit.isSaving}
          focusOnInlineVoidTap={!board.isOpenInline}
          onKeyDown={handleKeyDown}
          onKeyUp={handleKeyUp}
          onChange={handleChange}
          onBeforeWrite={suggestions.onBeforeWrite}
          onWritten={handleWritten}
          onPaste={handlePaste}
          onFocus={() => {
            if (isAllowed) prepareToEncrypt();
            board.onTextFocus();
          }}
          top={
            <>
              <DownloadToasts />
              <NoticeToasts />
              <ReplacedLine roomId={roomId} />
              {editWaitsIn === draftId && !isEditing && <EditWaits onContinue={onContinueEdit} />}
              {isEditing && (
                <EditBar
                  isSaving={edit.isSaving}
                  canCancel={edit.canCancel}
                  onCancel={edit.cancel}
                />
              )}
              {!isEditing && reply && (
                <ReplyBar
                  roomId={roomId}
                  direct={direct}
                  reply={reply}
                  isInThread={(threadOfReply(reply) ?? threadRootId) !== undefined}
                  onCancel={cancelReply}
                />
              )}
            </>
          }
          before={
            <RoomInputAddButton
              disabled={isEditing || writing === 'drafts'}
              onPickFile={() => pick('*')}
              onPickPhoto={() => pick('image/*,video/*')}
              onCreatePoll={canPoll ? () => setPollQuestion('') : undefined}
            />
          }
          after={
            <BoxButtons
              isNarrow={isNarrow}
              onPoll={!isPhone && !isNarrow && canPoll ? () => setPollQuestion('') : undefined}
              isEditing={isEditing}
              isFormatting={isFormatting}
              onFormatting={() => setIsFormatting(!isFormatting)}
              tab={board.tab}
              onBoard={board.press}
              emojiRef={emojiRef}
              canSend={writing !== 'drafts' && !edit.isSaving}
              onSend={submit}
            />
          }
          bottom={
            isFormatting && (
              <>
                <Line variant="SurfaceVariant" size="300" />
                <Toolbar editing={isEditing} />
              </>
            )
          }
        />
        {isTouch ? (
          board.isOpen && (
            <div
              className={css.InlineBoard}
              style={{ height: inlineBoardHeight(board.keyboard, board.isSearched, boxHeight) }}
              {...board.inlineProps}
            >
              {emojiBoard}
            </div>
          )
        ) : (
          <PopOut
            anchor={board.anchor}
            position="Top"
            align="End"
            offset={16}
            alignOffset={-44}
            wideSheet
            content={emojiBoard}
          >
            {null}
          </PopOut>
        )}
        <DropLayer open={isDragOver} roomName={roomName} />
        {pollQuestion !== undefined && (
          <PollCreateDialog
            roomId={roomId}
            focus={sendFocus}
            showHidden={showHidden}
            question={pollQuestion}
            onClose={() => setPollQuestion(undefined)}
            // One made in a thread belongs to the room all the same.
            onSent={threadRootId === undefined ? () => onSent?.() : undefined}
          />
        )}
        {compression.dialog}
      </div>
    );
  }
);
RoomInput.displayName = 'RoomInput';
