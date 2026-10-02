import React, {
  KeyboardEventHandler,
  forwardRef,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { useAtom } from 'jotai';
import { isKeyHotkey } from 'is-hotkey';
import { ReactEditor } from 'slate-react';
import { Transforms, Editor, Descendant, Node, Range } from 'slate';
import { Box, Icon, IconButton, Icons, Line, Text, config } from 'folds';
import { PackImageReader } from '../../plugins/custom-emoji';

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
} from '../../components/editor';
import { collectMentions } from '../../components/editor/output';
import { EmojiBoard, EmojiBoardTab } from '../../components/emoji-board';
import { useKeyboardHeight } from '../../hooks/useKeyboardHeight';
import { useModalHistoryClose } from '../../hooks/useModalHistoryClose';
import { DownloadToasts } from './DownloadToasts';
import { NoticeToasts } from './NoticeToasts';
import { useTypingNotice } from '../../hooks/useTypingNotice';
import {
  roomIdToMsgDraftAtomFamily,
  roomIdToReplyDraftAtomFamily,
} from '../../state/room/roomInputDrafts';
import { useSetting } from '../../state/hooks/settings';
import { settingsAtom } from '../../state/settings';
import { getMentionContent, trimReplyFromBody } from '../../utils/room';
import { scaleSystemEmojiWithSpoilers } from '../../plugins/react-custom-html-parser';
import { getMessageEdit, getMessageEditInitialValue } from './message/messageEdit';
import { mobileOrTablet } from '../../utils/user-agent';
import { useElementSizeObserver } from '../../hooks/useElementSizeObserver';
import { ReplyLayout } from '../../components/message';
import colorMXID from '../../../util/colorMXID';
import { useComposingCheck } from '../../hooks/useComposingCheck';
import { PopOut } from '../../components/popout';
import { usePushNotice } from '../../hooks/useNotice';
import { EventItem, Focus, JsonValue } from '../../../backend/protocol.gen';
import { useAccount, useCommand } from '../../../backend/hooks';
import { memberName, useMember } from '../../hooks/useMembers';

// Sends are fire-and-forget by design (the composer frees on submit, never on
// completion), so every send promise needs a terminal handler or the rejection
// goes unhandled. There is no toast: the local echo turns into a failed row
// that carries the Retry and Delete actions.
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
const SHRUG = '¯\\_(ツ)_/¯';
const TABLEFLIP = '(╯°□°)╯︵ ┻━┻';
const UNFLIP = '┬─┬ノ( º_ºノ)';

const LIVE: Focus = { t: 'live' };

interface RoomInputProps {
  editor: Editor;
  roomId: string;
  direct: boolean;
  /** The message being edited, as it was when editing began. */
  editItem?: EventItem;
  onEdit?: (item?: EventItem) => void;
  /**
   * Notifies when the mobile inline emoji board opens/closes, so the room view
   * can hide the read-receipt bar that would otherwise sit below the board and
   * flash into view as the board resizes.
   */
  onInlineEmojiOpenChange?: (open: boolean) => void;
}
export const RoomInput = forwardRef<HTMLDivElement, RoomInputProps>(
  ({ editor, roomId, direct, editItem, onEdit, onInlineEmojiOpenChange }, ref) => {
    const ownUserId = useAccount();
    const command = useCommand();
    const focus = LIVE;
    const [enterForNewline] = useSetting(settingsAtom, 'enterForNewline');
    const [isMarkdown] = useSetting(settingsAtom, 'isMarkdown');
    const [hideActivity] = useSetting(settingsAtom, 'hideActivity');
    const [legacyUsernameColor] = useSetting(settingsAtom, 'legacyUsernameColor');
    const emojiBtnRef = useRef<HTMLButtonElement>(null);
    const pushNotice = usePushNotice();

    const [msgDraft, setMsgDraft] = useAtom(roomIdToMsgDraftAtomFamily(roomId));
    const [replyDraft, setReplyDraft] = useAtom(roomIdToReplyDraftAtomFamily(roomId));
    const replyUserID = replyDraft?.userId;
    const replyMember = useMember(roomId, replyUserID ?? '');

    // On touch the message is edited in-place in this composer (Discord-style),
    // not in a separate drawer/inline editor. The edit state is owned by the
    // room view and shared with the timeline; desktop keeps its inline editor
    // and ignores this.
    const composerEdit = mobileOrTablet();
    const editing = composerEdit && !!editItem;
    const [editSaving, setEditSaving] = useState(false);
    const editSavingRef = useRef(false);
    const cancelEdit = useCallback(() => {
      onEdit?.(undefined);
    }, [onEdit]);

    const replyUsernameColor =
      legacyUsernameColor || direct ? colorMXID(replyUserID ?? '') : undefined;

    const [toolbar, setToolbar] = useSetting(settingsAtom, 'editorToolbar');
    const [autocompleteQuery, setAutocompleteQuery] =
      useState<AutocompleteQuery<AutocompletePrefix>>();

    const sendTypingStatus = useTypingNotice(roomId);

    const [hideStickerBtn, setHideStickerBtn] = useState(document.body.clientWidth < 500);

    const isComposing = useComposingCheck();

    useElementSizeObserver(
      useCallback(() => document.body, []),
      useCallback((width) => setHideStickerBtn(width < 500), [])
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
    const editingRef = useRef(editing);
    editingRef.current = editing;
    useEffect(() => {
      if (!composerEdit) return;
      const state = editStateRef.current;
      const activeEditId = editItem?.id;

      const replaceEditorContent = (value: Descendant[]) => {
        Transforms.select(editor, {
          anchor: Editor.start(editor, []),
          focus: Editor.end(editor, []),
        });
        editor.insertFragment(value);
        moveCursor(editor);
      };

      if (activeEditId && activeEditId !== state.editId && editItem) {
        if (state.editId === undefined) {
          state.stashed = isEmptyEditor(editor)
            ? null
            : JSON.parse(JSON.stringify(editor.children));
        }
        state.editId = activeEditId;
        setReplyDraft(undefined);
        replaceEditorContent(getMessageEditInitialValue(editItem, isMarkdown));
      } else if (!activeEditId && state.editId !== undefined) {
        state.editId = undefined;
        if (state.stashed) {
          replaceEditorContent(state.stashed);
        } else {
          resetEditor(editor);
        }
        state.stashed = null;
      }
    }, [composerEdit, editItem, editor, isMarkdown, setReplyDraft]);

    useEffect(
      () => () => {
        // When unmounting mid-edit, persist the stashed draft, not the edit body.
        const currentDraft = isEmptyEditor(editor)
          ? []
          : JSON.parse(JSON.stringify(editor.children));
        const draftToSave = editingRef.current ? editStateRef.current.stashed ?? [] : currentDraft;
        setMsgDraft(draftToSave);
        resetEditor(editor);
        resetEditorHistory(editor);
      },
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [roomId, editor, setMsgDraft]
    );

    const submit = useCallback(() => {
      if (editing && editItem) {
        if (editSavingRef.current) return;
        const submittedValue = editor.children;
        const edit = getMessageEdit(ownUserId, editItem, editor, isMarkdown);
        if (!edit) {
          cancelEdit();
          sendTypingStatus(false);
          return;
        }
        editSavingRef.current = true;
        setEditSaving(true);
        command('timeline.edit', {
          roomId,
          focus,
          itemId: editItem.id,
          content: edit.content as JsonValue,
          mentions: edit.mentions as JsonValue,
        })
          .then(() => {
            // A late completion must not consume a new draft.
            if (editor.children === submittedValue) {
              cancelEdit();
              sendTypingStatus(false);
            }
          })
          .catch((error) => {
            logSendError(error);
            pushNotice('Failed to send edit', 'error');
          })
          .finally(() => {
            editSavingRef.current = false;
            setEditSaving(false);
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
      let msgType = 'm.text';

      if (commandName) {
        plainText = trimCommand(commandName, plainText);
        customHtml = trimCommand(commandName, customHtml);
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
      } else if (commandName) {
        // The other commands have not moved to the backend yet. The text
        // stays in the composer rather than being sent as a message.
        pushNotice(`The /${commandName} command is not available yet`, 'error');
        return;
      }

      if (plainText === '') return;

      const body = plainText;
      const formattedBody = customHtml;
      const mentionData = collectMentions(ownUserId, editor);

      const content: Record<string, JsonValue> = {
        msgtype: msgType,
        body,
      };

      if (replyDraft && replyDraft.userId !== ownUserId) {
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
      command('timeline.send', {
        roomId,
        focus,
        content,
        replyTo: replyDraft?.eventId,
      }).catch(logSendError);
      resetEditor(editor);
      resetEditorHistory(editor);
      setReplyDraft(undefined);
      sendTypingStatus(false);
    }, [
      command,
      ownUserId,
      roomId,
      focus,
      editor,
      replyDraft,
      sendTypingStatus,
      setReplyDraft,
      isMarkdown,
      editing,
      editItem,
      cancelEdit,
      pushNotice,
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

    const handleStickerSelect = (
      mxc: string,
      shortcode: string,
      label: string,
      image?: PackImageReader
    ) => {
      const content: Record<string, JsonValue> = {
        body: image?.body || label || shortcode,
        url: mxc,
        info: (image?.info ?? {}) as JsonValue,
        'm.mentions': getMentionContent(
          replyDraft && replyDraft.userId !== ownUserId ? [replyDraft.userId] : [],
          false
        ) as JsonValue,
      };
      command('timeline.send', {
        roomId,
        focus,
        content,
        eventType: 'm.sticker',
        replyTo: replyDraft?.eventId,
      }).catch(logSendError);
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
      if (inlineEmoji && emojiBoardTab !== undefined && !closingEmojiRef.current) {
        closingEmojiRef.current = true;
        window.clearTimeout(closeFallbackRef.current);
        closeFallbackRef.current = window.setTimeout(unmountEmojiBoard, 500);
      }
    }, [inlineEmoji, emojiBoardTab, unmountEmojiBoard]);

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
            aria-label="Stickers"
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
      <div ref={ref}>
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
          placeholder="Send a message..."
          onKeyDown={handleKeyDown}
          onKeyUp={handleKeyUp}
          top={
            <>
              <DownloadToasts />
              <NoticeToasts />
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
                        <ReplyLayout
                          userColor={replyUsernameColor}
                          username={
                            <Text size="T300" truncate>
                              <b>{memberName(replyMember, replyDraft.userId)}</b>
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
          after={
            <>
              <IconButton
                variant="SurfaceVariant"
                size="300"
                radii="300"
                aria-label="Formatting"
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
                aria-label="Send"
                // `aria-disabled` rather than `disabled`: a real `disabled`
                // suppresses mouse events, which would kill the `onMouseDown`
                // preventDefault below and let the Android soft keyboard close.
                aria-disabled={editSaving}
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
      </div>
    );
  }
);
