import React, { KeyboardEvent, useCallback, useLayoutEffect, useRef, useState } from 'react';
import classNames from 'classnames';
import { Chip, Icon, IconButton, Icons, Line, Spinner, Text, as, color } from 'folds';
import { isKeyHotkey } from 'is-hotkey';
import { ReactEditor } from 'slate-react';
import { useAccount, useRetainStream, useSignIn } from '../../../../backend/hooks';
import type { EventItem, Focus } from '../../../../backend/protocol.gen';
import { Announced } from '../../../components/Announced';
import {
  AutocompletePrefix,
  CustomEditor,
  EmoticonAutocomplete,
  RoomMentionAutocomplete,
  Toolbar,
  UserMentionAutocomplete,
  createEmoticonElement,
  moveCursor,
  startEditorWith,
  useEditor,
} from '../../../components/editor';
import { EmojiBoard } from '../../../components/emoji-board';
import { PopOut } from '../../../components/popout';
import { useComposingCheck } from '../../../hooks/useComposingCheck';
import { useEscapeWhile } from '../../../hooks/useEscapeWhile';
import { useSetting } from '../../../state/preferences';
import { draftKey } from '../../../state/room/roomInputDrafts';
import { mobileOrTablet } from '../../../utils/user-agent';
import { escapeTaken, takeEscape } from '../../../utils/escapeTaken';
import { useSuggestionQuery } from '../useSuggestionQuery';
import { editBoxGoes, openEditIn } from './keptEdit';
import { getMessageEditInitialValue } from './messageEdit';
import { useBoxSave } from './useBoxSave';
import * as css from './MessageEditor.css';

const NAME = 'Edit message...';

const SUGGESTIONS = {
  [AutocompletePrefix.RoomMention]: RoomMentionAutocomplete,
  [AutocompletePrefix.UserMention]: UserMentionAutocomplete,
  [AutocompletePrefix.Emoticon]: EmoticonAutocomplete,
  // Commands are for new messages.
  [AutocompletePrefix.Command]: undefined,
} as const;

/** Whether suggestions are on screen: a word may ask for some and find none. */
const suggestionsShown = (): boolean => !!document.querySelector('[data-autocomplete-menu]');

type EmojiButtonProps = {
  roomId: string;
  onPick: (key: string, shortcode: string) => void;
  /** The board has closed. */
  onClosed: () => void;
};
function EmojiButton({ roomId, onPick, onClosed }: EmojiButtonProps) {
  const [anchor, setAnchor] = useState<DOMRect>();
  const close = () => {
    setAnchor(undefined);
    onClosed();
  };
  return (
    <PopOut
      wideSheet
      anchor={anchor}
      position="Top"
      align="End"
      alignOffset={-8}
      content={
        <EmojiBoard
          roomId={roomId}
          returnFocusOnDeactivate={false}
          onEmojiSelect={onPick}
          onCustomEmojiSelect={onPick}
          requestClose={close}
        />
      }
    >
      <IconButton
        variant="SurfaceVariant"
        size="300"
        radii="300"
        aria-label="Emoji"
        aria-pressed={!!anchor}
        onClick={(evt) => setAnchor(evt.currentTarget.getBoundingClientRect())}
      >
        <Icon size="400" src={Icons.Smile} filled={!!anchor} />
      </IconButton>
    </PopOut>
  );
}

type MessageEditorProps = {
  roomId: string;
  focus: Focus;
  showHidden: boolean;
  item: EventItem;
  /** Whether the edit may take the keyboard: not if nobody asked for it just now. */
  mayTakeFocus?: () => boolean;
  /** Called once the edit is over: saved, canceled or without a change. */
  onCancel: () => void;
};

/** The box for one message: another message gets another. */
const EditBox = as<'div', MessageEditorProps>(
  (
    {
      as: Base = 'div',
      className,
      roomId,
      focus,
      showHidden,
      item,
      mayTakeFocus,
      onCancel,
      onKeyDown,
      ...props
    },
    ref
  ) => {
    const account = useAccount();
    const signIn = useSignIn();
    const editor = useEditor();
    const [isMarkdown] = useSetting('markdown');
    const [enterForNewline] = useSetting('enterForNewline');
    const [formatsAtFirst] = useSetting('formattingToolbar');
    const [formats, setFormats] = useState(formatsAtFirst);
    const isComposing = useComposingCheck();
    // The first suggestions have their order before they are asked for.
    useRetainStream('mentionRecency', { roomId }, account);

    const { keptText, changed, save, cancel, step, failed } = useBoxSave({
      account,
      roomId,
      focus,
      showHidden,
      item,
      editor,
      draftId: draftKey(account, roomId, focus.t === 'thread' ? focus.rootId : undefined, signIn),
      isMarkdown,
      onDone: onCancel,
    });
    const saving = step !== undefined;

    // The words are there before anything is drawn, and are not read again:
    // whatever becomes of the message, what is written here stays.
    const [start] = useState(() => {
      startEditorWith(editor, keptText(item) ?? getMessageEditInitialValue(item, isMarkdown));
      return editor.children;
    });

    // Before the first paint, so that no key pressed right after goes elsewhere.
    const opening = useRef(mayTakeFocus);
    useLayoutEffect(() => {
      if (mobileOrTablet() || opening.current?.() === false) return;
      ReactEditor.focus(editor);
    }, [editor]);
    useLayoutEffect(() => openEditIn(editor), [editor]);
    const eventId = useRef(item.eventId);
    useLayoutEffect(() => {
      eventId.current = item.eventId;
    });
    useLayoutEffect(() => () => editBoxGoes(editor, eventId.current), [editor]);

    const { query, close, onPress, onBeforeWrite, onWritten, onTextChange, onRelease } =
      useSuggestionQuery(editor);
    const closeSuggestions = useCallback(() => {
      close();
      ReactEditor.focus(editor);
    }, [editor, close]);
    // What was picked is drawn first: the caret goes behind it.
    const focusSoon = useRef<number>(undefined);
    useLayoutEffect(() => () => window.cancelAnimationFrame(focusSoon.current ?? 0), []);
    const focusAgain = () => {
      focusSoon.current = requestAnimationFrame(() => ReactEditor.focus(editor));
    };
    const Suggestions = query && SUGGESTIONS[query.prefix];

    // A field that takes no keys tells of none.
    useEscapeWhile(step === 'asked', cancel);
    const handleRootKeyDown = (evt: KeyboardEvent<HTMLDivElement>) => {
      onKeyDown?.(evt);
      if (saving && isKeyHotkey('escape', evt) && evt.currentTarget.contains(evt.target as Node)) {
        takeEscape(evt.nativeEvent);
      }
    };

    const handleKeyDown = (evt: KeyboardEvent) => {
      onPress(evt);
      const asksToSave =
        isKeyHotkey('mod+enter', evt) || (!enterForNewline && isKeyHotkey('enter', evt));
      if (asksToSave && !isComposing(evt)) {
        evt.preventDefault();
        if (!evt.repeat) save();
        return;
      }
      if (!isKeyHotkey('escape', evt)) return;
      evt.preventDefault();
      if (escapeTaken(evt.nativeEvent)) return;
      takeEscape(evt.nativeEvent);
      if (evt.repeat) return;
      if (query) {
        const shown = suggestionsShown();
        close();
        if (shown) return;
      }
      cancel();
    };
    const handleKeyUp = (evt: KeyboardEvent) => {
      if (isKeyHotkey('escape', evt)) evt.preventDefault();
      else onRelease();
    };
    const handleChange = () => {
      if (editor.operations.every(({ type }) => type === 'set_selection')) return;
      changed();
      onTextChange();
    };
    const insertEmoji = (key: string, shortcode: string) => {
      editor.insertNode(createEmoticonElement(key, shortcode));
      moveCursor(editor);
    };

    return (
      <Base
        {...props}
        className={classNames(css.Box, className)}
        onKeyDown={handleRootKeyDown}
        ref={ref}
      >
        {query && Suggestions && (
          <Suggestions
            roomId={roomId}
            editor={editor}
            query={query as never}
            requestClose={closeSuggestions}
          />
        )}
        <CustomEditor
          editor={editor}
          initialValue={start}
          placeholder={NAME}
          readOnly={saving}
          onKeyDown={handleKeyDown}
          onKeyUp={handleKeyUp}
          onChange={handleChange}
          onBeforeWrite={onBeforeWrite}
          onWritten={onWritten}
          bottom={
            <>
              <div className={css.Actions}>
                <div className={css.Group}>
                  <Chip
                    variant="Primary"
                    fill="Soft"
                    radii="Pill"
                    outlined
                    disabled={saving}
                    before={
                      saving ? <Spinner variant="Primary" fill="Soft" size="100" /> : undefined
                    }
                    onClick={save}
                  >
                    <Text size="B300">Save</Text>
                  </Chip>
                  <Chip
                    variant="SurfaceVariant"
                    fill="Soft"
                    radii="Pill"
                    disabled={step === 'handedOver'}
                    onClick={cancel}
                  >
                    <Text size="B300">Cancel</Text>
                  </Chip>
                  <Announced>
                    {failed && (
                      <Text as="span" size="T200" style={{ color: color.Critical.Main }}>
                        Failed to save edit
                      </Text>
                    )}
                  </Announced>
                </div>
                <div className={css.Group}>
                  <IconButton
                    variant="SurfaceVariant"
                    size="300"
                    radii="300"
                    aria-label="Formatting"
                    aria-expanded={formats}
                    onClick={() => setFormats(!formats)}
                  >
                    <Icon size="400" src={formats ? Icons.AlphabetUnderline : Icons.Alphabet} />
                  </IconButton>
                  <EmojiButton roomId={roomId} onPick={insertEmoji} onClosed={focusAgain} />
                </div>
              </div>
              {formats && (
                <div>
                  <Line variant="SurfaceVariant" size="300" />
                  <Toolbar editing />
                </div>
              )}
            </>
          }
        />
      </Base>
    );
  }
);

/** Edits a message in its own place. On touch the composer does that instead. */
export const MessageEditor = as<'div', MessageEditorProps>((props, ref) => (
  <EditBox key={props.item.id} {...props} ref={ref} />
));
