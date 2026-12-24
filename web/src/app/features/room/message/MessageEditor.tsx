import React, {
  KeyboardEventHandler,
  MouseEventHandler,
  useCallback,
  useEffect,
  useLayoutEffect,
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
import { Descendant, Editor, Transforms } from 'slate';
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
  startEditorWith,
  useEditor,
} from '../../../components/editor';
import { useSetting } from '../../../state/preferences';
import { Announced } from '../../../components/Announced';
import { UseStateProvider } from '../../../components/UseStateProvider';
import { EmojiBoard } from '../../../components/emoji-board';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { EditAborted, getMessageEditInitialValue, saveMessageEdit } from './messageEdit';
import { useKeptEdit } from './keptEdit';
import { EventItem, Focus, JsonValue } from '../../../../backend/protocol.gen';
import { useAccount, useCommand, useRetainStream, useSignIn } from '../../../../backend/hooks';
import { mobileOrTablet } from '../../../utils/user-agent';
import { isCancelledEdit, useEditSave } from './useEditSave';
import { onUpdateReload, takeCarriedEditText } from '../../../state/updateCarry';
import { draftKey } from '../../../state/room/roomInputDrafts';
import { usePushNotice } from '../../../hooks/useNotice';
import { useComposingCheck } from '../../../hooks/useComposingCheck';
import { PopOut } from '../../../components/popout';
import { useEscapeWhile } from '../../../hooks/useEscapeWhile';
import { escapeTaken, takeEscape } from '../../../utils/escapeTaken';

type MessageEditorProps = {
  roomId: string;
  focus: Focus;
  showHidden: boolean;
  item: EventItem;
  /** Whether an edit that opens again by itself may take the focus. */
  mayTakeFocus?: () => boolean;
  onCancel: () => void;
};

/** How long a saved edit the send queue took waits for its message to show it. */
const QUEUED_EDIT_WAIT = 3000;

export const MessageEditor = as<'div', MessageEditorProps>(
  ({ roomId, focus, showHidden, item, mayTakeFocus, onCancel, ...props }, ref) => {
    const ownUserId = useAccount();
    // Ready before "@" is typed, so that the suggestions open in their order.
    useRetainStream('mentionRecency', { roomId }, ownUserId);
    const editor = useEditor();
    const [enterForNewline] = useSetting('enterForNewline');
    const [globalToolbar] = useSetting('formattingToolbar');
    const [isMarkdown] = useSetting('markdown');
    const [toolbar, setToolbar] = useState(globalToolbar);
    const isComposing = useComposingCheck();
    const command = useCommand();
    const { save: saveEdit, cancel: cancelPendingEdit } = useEditSave();
    // Cancel can abort a reply lookup or a save waiting on its local echo.
    // A save of a server event locks Cancel once handed to the backend.
    const saveController = useRef<AbortController>(undefined);
    const [handedOver, setHandedOver] = useState(false);
    // What the message showed when an edit the send queue took was saved.
    const shownBeforeSave = useRef<string>(undefined);
    const handedOverRef = useRef(false);
    const initializedKey = useRef<string>(undefined);
    const pushNotice = usePushNotice();
    const signIn = useSignIn();
    const {
      keptText,
      changed,
      end: endKeptEdit,
      handOver,
    } = useKeptEdit({
      account: ownUserId,
      draftId: draftKey(ownUserId, roomId, focus.t === 'thread' ? focus.rootId : undefined, signIn),
      item,
      editor,
      isMarkdown,
    });
    const handleCancel = useCallback(() => {
      if (handedOverRef.current) return;
      saveController.current?.abort();
      cancelPendingEdit();
      endKeptEdit();
      onCancel();
    }, [cancelPendingEdit, endKeptEdit, onCancel]);
    const mounted = useRef(false);
    useEffect(() => {
      mounted.current = true;
      return () => {
        mounted.current = false;
      };
    }, []);
    useEffect(
      () => () => {
        if (!handedOverRef.current) saveController.current?.abort();
      },
      []
    );

    const [autocompleteQuery, setAutocompleteQuery] =
      useState<AutocompleteQuery<AutocompletePrefix>>();

    const [saveState, save] = useAsyncCallback(
      useCallback(async () => {
        const controller = new AbortController();
        saveController.current = controller;
        const { children } = editor;
        let settled: ReturnType<typeof handOver> | undefined;
        try {
          await saveMessageEdit({
            ownUserId,
            item,
            // What the editor holds when Save is pressed.
            children,
            isMarkdown,
            signal: controller.signal,
            fetchEvent: (eventId) => command('event.raw', { roomId, eventId }),
            onHandOver: () => {
              if (item.eventId) {
                handedOverRef.current = true;
                setHandedOver(true);
                settled = handOver();
              }
            },
            sendEdit: async (edit) => {
              const edited = await saveEdit(
                {
                  roomId,
                  focus,
                  showHidden,
                  itemId: item.id,
                  content: edit.content as JsonValue,
                  mentions: edit.mentions as JsonValue,
                },
                !item.eventId
              );
              // Taken by the send queue: the message shows the edit with
              // its next update, which may come after this answer.
              if (!edited.eventId) shownBeforeSave.current = JSON.stringify(item.body);
              return edited;
            },
          });
          // Emoji, formatting, or autocomplete can change Slate even while
          // Editable is read-only. Keep any changes made after submission.
          settled?.(false);
          const saved = editor.children === children;
          if (saved) endKeptEdit();
          return saved;
        } catch (error) {
          settled?.(true);
          // Nobody sees the editor say so any more.
          if (settled && !mounted.current) pushNotice('Failed to save edit', 'error');
          throw error;
        } finally {
          if (saveController.current === controller) saveController.current = undefined;
          handedOverRef.current = false;
          setHandedOver(false);
        }
      }, [
        command,
        saveEdit,
        ownUserId,
        editor,
        roomId,
        focus,
        showHidden,
        item,
        isMarkdown,
        handOver,
        endKeptEdit,
        pushNotice,
      ])
    );

    useEscapeWhile(saveState.status === AsyncStatus.Loading && !handedOver, handleCancel);

    const handleSave = useCallback(() => {
      if (!saveController.current && saveState.status !== AsyncStatus.Loading) {
        // `useAsyncCallback` rethrows so the caller can await it; nothing here
        // does, and the failure is already reflected in `saveState`.
        save().catch((error) => {
          if (error instanceof EditAborted || isCancelledEdit(error)) return;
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
          // One press does one thing: the toolbar's menu takes it itself, then
          // go the suggestions, then the edit, whatever the text ends in.
          if (escapeTaken(evt.nativeEvent)) return;
          takeEscape(evt.nativeEvent);
          if (evt.repeat) return;
          if (autocompleteQuery) {
            const menuShown = !!document.querySelector('[data-autocomplete-menu]');
            setAutocompleteQuery(undefined);
            if (menuShown) return;
          }
          handleCancel();
        }
      },
      [autocompleteQuery, handleCancel, handleSave, enterForNewline, isComposing]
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

    // The editor opens with the draft already in it, so it takes focus at
    // once: what is typed right after it opens (the up arrow, then the
    // text) lands in it, never in the field focused before.
    const [{ startWith, again }] = useState(() => {
      initializedKey.current = item.id;
      const text = takeCarriedEditText(ownUserId, roomId, item.eventId) ?? keptText(item);
      startEditorWith(editor, text ?? getMessageEditInitialValue(item, isMarkdown));
      return { startWith: editor.children, again: !!text };
    });
    // Asked once, as it opens.
    const openedFocused = useRef(true);
    useLayoutEffect(() => {
      if (again && mayTakeFocus) openedFocused.current = mayTakeFocus();
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    useLayoutEffect(() => {
      if (mobileOrTablet() || !openedFocused.current) return;
      ReactEditor.focus(editor);
    }, [editor]);
    useEffect(() => {
      // The item changes when its echo is confirmed; the draft is seeded
      // once. Another message in the same editor starts its own.
      if (initializedKey.current === item.id) return;
      initializedKey.current = item.id;
      Transforms.select(editor, {
        anchor: Editor.start(editor, []),
        focus: Editor.end(editor, []),
      });
      editor.insertFragment(
        takeCarriedEditText(ownUserId, roomId, item.eventId) ??
          keptText(item) ??
          getMessageEditInitialValue(item, isMarkdown)
      );
      if (!mobileOrTablet()) ReactEditor.focus(editor);
    }, [editor, item, isMarkdown, ownUserId, roomId, keptText]);

    // An update's reload takes the edit along and opens it again (see `updateCarry`).
    const { eventId } = item;
    useEffect(
      () =>
        onUpdateReload(() =>
          eventId
            ? {
                edit: {
                  account: ownUserId,
                  roomId,
                  eventId,
                  text: JSON.parse(JSON.stringify(editor.children)) as Descendant[],
                },
              }
            : undefined
        ),
      [editor, eventId, ownUserId, roomId]
    );

    // An edit the send queue took closes once the message shows it, so the
    // text it replaces never shows again in between; never later than
    // QUEUED_EDIT_WAIT.
    useEffect(() => {
      if (saveState.status !== AsyncStatus.Success || !saveState.data) return undefined;
      const before = shownBeforeSave.current;
      if (before === undefined || before !== JSON.stringify(item.body)) {
        shownBeforeSave.current = undefined;
        onCancel();
        return undefined;
      }
      const timer = setTimeout(() => {
        shownBeforeSave.current = undefined;
        onCancel();
      }, QUEUED_EDIT_WAIT);
      return () => clearTimeout(timer);
    }, [saveState, onCancel, item.body]);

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
          initialValue={startWith}
          onChange={changed}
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
                  <Chip
                    onClick={handleCancel}
                    variant="SurfaceVariant"
                    radii="Pill"
                    disabled={handedOver}
                  >
                    <Text size="B300">Cancel</Text>
                  </Chip>
                  <Announced>
                    {saveState.status === AsyncStatus.Error && (
                      // The editor stays open on failure, so the text is safe —
                      // this only makes the failure visible instead of silent.
                      <Text size="T200" style={{ color: color.Critical.Main }}>
                        Failed to save edit
                      </Text>
                    )}
                  </Announced>
                </Box>
                <Box gap="Inherit">
                  <IconButton
                    variant="SurfaceVariant"
                    size="300"
                    radii="300"
                    onClick={() => setToolbar(!toolbar)}
                    aria-label="Formatting"
                    aria-expanded={toolbar}
                  >
                    <Icon size="400" src={toolbar ? Icons.AlphabetUnderline : Icons.Alphabet} />
                  </IconButton>
                  <UseStateProvider initial={undefined}>
                    {(anchor: RectCords | undefined, setAnchor) => (
                      <PopOut
                        wideSheet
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
                          aria-label="Emoji"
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
                  <Toolbar editing />
                </div>
              )}
            </>
          }
        />
      </div>
    );
  }
);
