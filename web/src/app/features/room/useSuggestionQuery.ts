import { KeyboardEvent, useCallback, useEffect, useRef, useState } from 'react';
import { isKeyHotkey } from 'is-hotkey';
import { Editor, Node, Range, Text } from 'slate';
import {
  AUTOCOMPLETE_PREFIXES,
  AutocompletePrefix,
  AutocompleteQuery,
  getAutocompleteQuery,
  getHeldWord,
  getPrevWorldRange,
  isChangeHeld,
} from '../../components/editor';

type Query = AutocompleteQuery<AutocompletePrefix>;

/**
 * Whether the word before the caret may ask for suggestions, told by the text
 * the caret is in alone: a very long word is slow to walk through.
 */
const mayAsk = ({ children, selection }: Editor): boolean => {
  if (!selection || !Range.isCollapsed(selection)) return false;
  const { path, offset } = selection.anchor;
  const node = Node.getIf({ children } as Editor, path);
  if (!Text.isText(node)) return false;
  const before = node.text.slice(0, offset);
  const start = before.lastIndexOf(' ') + 1;
  // The word may begin in a text before this one, which has another format.
  if (start === 0 && path[path.length - 1] > 0) return true;
  return AUTOCOMPLETE_PREFIXES.some((prefix) => before.startsWith(prefix, start));
};

const wordAsking = (editor: Editor): Query | undefined => {
  const held = getHeldWord(editor);
  if (held) {
    const prefix = AUTOCOMPLETE_PREFIXES.find((sign) => held.word.startsWith(sign));
    return prefix && { range: held.range, prefix, text: held.word.slice(prefix.length) };
  }
  const range = mayAsk(editor) ? getPrevWorldRange(editor) : undefined;
  return range && getAutocompleteQuery<AutocompletePrefix>(editor, range, AUTOCOMPLETE_PREFIXES);
};

const isSame = (one: Query | undefined, other: Query | undefined): boolean =>
  one === other ||
  (!!one &&
    !!other &&
    one.prefix === other.prefix &&
    one.text === other.text &&
    Range.equals(one.range, other.range));

type Seen = Pick<Editor, 'children' | 'selection'> & { held: string | undefined };

/** How soon to look again whether what the user wrote has reached the editor. */
const HELD_CHECK_MS = 50;

/**
 * The word in a message box that asks for suggestions. It is looked up as soon
 * as the user has changed the text, so that a Tab pressed before its key is let
 * go takes a suggestion for all that was typed; and as a key is let go, for one
 * that moved the caret. That it was the user is told by a key pressed or by
 * what the page says of writing: an on-screen keyboard may tell of no key, or
 * let it go before the text has changed. A text the app itself puts in, such as
 * a draft, asks for nothing.
 */
export const useSuggestionQuery = (editor: Editor) => {
  const [query, setQuery] = useState<Query>();
  const pressed = useRef(false);
  const writing = useRef(false);
  const check = useRef<number>(undefined);
  const seen = useRef<Seen>(undefined);
  /** The held word whose list was closed: that it reaches the editor opens it no more. */
  const closed = useRef<string>(undefined);

  const lookUp = useCallback(() => {
    const { children, selection } = editor;
    const held = getHeldWord(editor)?.word;
    const last = seen.current;
    // What changed nothing since asks for nothing new.
    if (last?.children === children && last.selection === selection && last.held === held) return;
    seen.current = { children, selection, held };
    const next = wordAsking(editor);
    if (next && closed.current === next.prefix + next.text) return;
    closed.current = undefined;
    setQuery((shown) => (isSame(shown, next) ? shown : next));
  }, [editor]);

  // A key pressed in the box may be let go elsewhere, or in another window.
  useEffect(() => {
    const letGo = () => {
      pressed.current = false;
    };
    window.addEventListener('keyup', letGo, true);
    window.addEventListener('blur', letGo);
    return () => {
      window.removeEventListener('keyup', letGo, true);
      window.removeEventListener('blur', letGo);
    };
  }, []);

  /** The next change of the text is the user's only while one of theirs is on its way. */
  const settle = useCallback(() => {
    window.clearTimeout(check.current);
    if (isChangeHeld(editor)) check.current = window.setTimeout(settle, HELD_CHECK_MS);
    else writing.current = false;
  }, [editor]);
  useEffect(
    () => () => {
      window.clearTimeout(check.current);
      writing.current = false;
      closed.current = undefined;
    },
    [editor]
  );

  /** For each key pressed in the box, before anything is done for it. */
  const onPress = useCallback((evt: KeyboardEvent) => {
    // Escape may change the text too, but never opens suggestions.
    pressed.current = !isKeyHotkey('escape', evt);
  }, []);
  /** Before the user writes or deletes. */
  const onBeforeWrite = useCallback(() => {
    writing.current = true;
    window.clearTimeout(check.current);
    check.current = window.setTimeout(settle);
  }, [settle]);
  /** Once that is on the page. */
  const onWritten = useCallback(() => {
    lookUp();
    settle();
  }, [lookUp, settle]);
  /** For each change of the text, not of the caret alone. */
  const onTextChange = useCallback(() => {
    if (!pressed.current && !writing.current) return;
    pressed.current = false;
    lookUp();
  }, [lookUp]);
  /** For each key let go, but Escape. */
  const onRelease = useCallback(() => {
    pressed.current = false;
    lookUp();
  }, [lookUp]);
  const close = useCallback(() => {
    closed.current = getHeldWord(editor)?.word;
    setQuery(undefined);
  }, [editor]);

  return { query, close, onPress, onBeforeWrite, onWritten, onTextChange, onRelease };
};
