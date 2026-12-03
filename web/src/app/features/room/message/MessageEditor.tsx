import React, {
  KeyboardEventHandler,
  MouseEventHandler,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import {
  Box,
  Chip,
  Icon,
  IconButton,
  Icons,
  Line,
  RectCords,
  Spinner,
  Text,
  as,
  color,
  config,
} from 'folds';
import { Editor, Transforms } from 'slate';
import { ReactEditor } from 'slate-react';
import { isKeyHotkey } from 'is-hotkey';
import {
  AUTOCOMPLETE_PREFIXES,
  AutocompletePrefix,
  AutocompleteQuery,
  CustomEditor,
  EmoticonAutocomplete,
  RoomMentionAutocomplete,
  Toolbar,
  UserMentionAutocomplete,
  createEmoticonElement,
  getAutocompleteQuery,
  getPrevWorldRange,
  moveCursor,
  useEditor,
} from '../../../components/editor';
import { useSetting } from '../../../state/hooks/settings';
import { settingsAtom } from '../../../state/settings';
import { UseStateProvider } from '../../../components/UseStateProvider';
import { EmojiBoard } from '../../../components/emoji-board';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { getMessageEdit, getMessageEditInitialValue } from './messageEdit';
import { EventItem, Focus, JsonValue } from '../../../../backend/protocol.gen';
import { useAccount, useCommand } from '../../../../backend/hooks';
import { mobileOrTablet } from '../../../utils/user-agent';
import { useComposingCheck } from '../../../hooks/useComposingCheck';
import { PopOut } from '../../../components/popout';

type MessageEditorProps = {
  roomId: string;
  focus: Focus;
  item: EventItem;
  onCancel: () => void;
};
export const MessageEditor = as<'div', MessageEditorProps>(
  ({ roomId, focus, item, onCancel, ...props }, ref) => {
    const ownUserId = useAccount();
    const command = useCommand();
    const editor = useEditor();
    const [enterForNewline] = useSetting(settingsAtom, 'enterForNewline');
    const [globalToolbar] = useSetting(settingsAtom, 'editorToolbar');
    const [isMarkdown] = useSetting(settingsAtom, 'isMarkdown');
    const [toolbar, setToolbar] = useState(globalToolbar);
    const isComposing = useComposingCheck();
    const saving = useRef(false);
    // The edit on its way, if any: Cancel, Escape and closing the editor
    // stop it, so it is not sent later, once its message is.
    const pendingEdit = useRef<string>(undefined);
    const initializedKey = useRef<string>(undefined);
    const cancelPendingEdit = useCallback(() => {
      const editId = pendingEdit.current;
      if (!editId) return;
      pendingEdit.current = undefined;
      command('timeline.cancelEdit', { editId }).catch((error) => {
        console.error('[MessageEditor] Failed to cancel edit:', error);
      });
    }, [command]);
    const handleCancel = useCallback(() => {
      cancelPendingEdit();
      onCancel();
    }, [cancelPendingEdit, onCancel]);
    useEffect(() => cancelPendingEdit, [cancelPendingEdit]);

    const [autocompleteQuery, setAutocompleteQuery] =
      useState<AutocompleteQuery<AutocompletePrefix>>();

    const [saveState, save] = useAsyncCallback(
      useCallback(async () => {
        const submittedValue = editor.children;
        const edit = getMessageEdit(ownUserId, item, editor, isMarkdown);
        if (!edit) return true;
        saving.current = true;
        const editId = crypto.randomUUID();
        pendingEdit.current = editId;
        try {
          await command('timeline.edit', {
            roomId,
            focus,
            itemId: item.id,
            content: edit.content as JsonValue,
            mentions: edit.mentions as JsonValue,
            editId,
          });
          // Emoji, formatting, or autocomplete can change Slate even while
          // Editable is read-only. Keep any changes made after submission.
          return editor.children === submittedValue;
        } finally {
          if (pendingEdit.current === editId) pendingEdit.current = undefined;
          saving.current = false;
        }
      }, [command, ownUserId, editor, roomId, focus, item, isMarkdown])
    );

    const handleSave = useCallback(() => {
      if (!saving.current && saveState.status !== AsyncStatus.Loading) {
        // `useAsyncCallback` rethrows so the caller can await it; nothing here
        // does, and the failure is already reflected in `saveState`.
        save().catch((error) => {
          console.error('[MessageEditor] Failed to save edit:', error);
        });
      }
    }, [saveState, save]);

    const handleKeyDown: KeyboardEventHandler = useCallback(
      (evt) => {
        if (
          (isKeyHotkey('mod+enter', evt) || (!enterForNewline && isKeyHotkey('enter', evt))) &&
          !isComposing(evt)
        ) {
          evt.preventDefault();
          handleSave();
        }
        if (isKeyHotkey('escape', evt)) {
          evt.preventDefault();
          handleCancel();
        }
      },
      [handleCancel, handleSave, enterForNewline, isComposing]
    );

    const handleKeyUp: KeyboardEventHandler = useCallback(
      (evt) => {
        if (isKeyHotkey('escape', evt)) {
          evt.preventDefault();
          return;
        }

        const prevWordRange = getPrevWorldRange(editor);
        const query = prevWordRange
          ? getAutocompleteQuery<AutocompletePrefix>(editor, prevWordRange, AUTOCOMPLETE_PREFIXES)
          : undefined;
        setAutocompleteQuery(query);
      },
      [editor]
    );

    const handleCloseAutocomplete = useCallback(() => {
      ReactEditor.focus(editor);
      setAutocompleteQuery(undefined);
    }, [editor]);

    const handleEmoticonSelect = (key: string, shortcode: string) => {
      editor.insertNode(createEmoticonElement(key, shortcode));
      moveCursor(editor);
    };

    useEffect(() => {
      // The item changes when its echo is confirmed; the draft is seeded once.
      if (initializedKey.current === item.id) return;
      initializedKey.current = item.id;
      const initialValue = getMessageEditInitialValue(item, isMarkdown);

      Transforms.select(editor, {
        anchor: Editor.start(editor, []),
        focus: Editor.end(editor, []),
      });

      editor.insertFragment(initialValue);
      if (!mobileOrTablet()) ReactEditor.focus(editor);
    }, [editor, item, isMarkdown]);

    useEffect(() => {
      if (saveState.status === AsyncStatus.Success && saveState.data) {
        onCancel();
      }
    }, [saveState, onCancel]);

    return (
      <div {...props} ref={ref}>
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
          editor={editor}
          readOnly={saveState.status === AsyncStatus.Loading}
          placeholder="Edit message..."
          onKeyDown={handleKeyDown}
          onKeyUp={handleKeyUp}
          bottom={
            <>
              <Box
                style={{ padding: config.space.S200, paddingTop: 0 }}
                alignItems="End"
                justifyContent="SpaceBetween"
                gap="100"
              >
                <Box gap="Inherit" alignItems="Center">
                  <Chip
                    onClick={handleSave}
                    variant="Primary"
                    radii="Pill"
                    disabled={saveState.status === AsyncStatus.Loading}
                    outlined
                    before={
                      saveState.status === AsyncStatus.Loading ? (
                        <Spinner variant="Primary" fill="Soft" size="100" />
                      ) : undefined
                    }
                  >
                    <Text size="B300">Save</Text>
                  </Chip>
                  <Chip onClick={handleCancel} variant="SurfaceVariant" radii="Pill">
                    <Text size="B300">Cancel</Text>
                  </Chip>
                  {saveState.status === AsyncStatus.Error && (
                    // The editor stays open on failure, so the text is safe —
                    // this only makes the failure visible instead of silent.
                    <Text size="T200" style={{ color: color.Critical.Main }}>
                      Failed to save edit
                    </Text>
                  )}
                </Box>
                <Box gap="Inherit">
                  <IconButton
                    variant="SurfaceVariant"
                    size="300"
                    radii="300"
                    onClick={() => setToolbar(!toolbar)}
                  >
                    <Icon size="400" src={toolbar ? Icons.AlphabetUnderline : Icons.Alphabet} />
                  </IconButton>
                  <UseStateProvider initial={undefined}>
                    {(anchor: RectCords | undefined, setAnchor) => (
                      <PopOut
                        anchor={anchor}
                        alignOffset={-8}
                        position="Top"
                        align="End"
                        content={
                          <EmojiBoard
                            roomId={roomId}
                            returnFocusOnDeactivate={false}
                            onEmojiSelect={handleEmoticonSelect}
                            onCustomEmojiSelect={handleEmoticonSelect}
                            requestClose={() => {
                              setAnchor((v) => {
                                if (v) {
                                  if (!mobileOrTablet()) ReactEditor.focus(editor);
                                  return undefined;
                                }
                                return v;
                              });
                            }}
                          />
                        }
                      >
                        <IconButton
                          aria-pressed={anchor !== undefined}
                          onClick={
                            ((evt) =>
                              setAnchor(
                                evt.currentTarget.getBoundingClientRect()
                              )) as MouseEventHandler<HTMLButtonElement>
                          }
                          variant="SurfaceVariant"
                          size="300"
                          radii="300"
                        >
                          <Icon size="400" src={Icons.Smile} filled={anchor !== undefined} />
                        </IconButton>
                      </PopOut>
                    )}
                  </UseStateProvider>
                </Box>
              </Box>
              {toolbar && (
                <div>
                  <Line variant="SurfaceVariant" size="300" />
                  <Toolbar />
                </div>
              )}
            </>
          }
        />
      </div>
    );
  }
);
