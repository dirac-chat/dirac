import { KeyboardEvent, useCallback, useEffect, useRef, useState } from 'react';
import { isKeyHotkey } from 'is-hotkey';
import { Editor, Node, Range, Text } from 'slate';
import {
  AUTOCOMPLETE_PREFIXES,
  AutocompletePrefix,
  AutocompleteQuery,
  getAutocompleteQuery,
  getPrevWorldRange,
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

/**
 * The word in a message box that asks for suggestions. It is looked up as soon
 * as a key has changed the text, so that a Tab pressed before that key is let
 * go takes a suggestion for all that was typed; and as a key is let go, for
 * one that moved the caret and for keyboards that tell of no press. A text the
 * app itself puts in, such as a draft, asks for nothing.
 */
export const useSuggestionQuery = (editor: Editor) => {
  const [query, setQuery] = useState<Query>();
  const pressed = useRef(false);
  const seen = useRef<Pick<Editor, 'children' | 'selection'>>(undefined);

  const lookUp = useCallback(() => {
    const { children, selection } = editor;
    // A key that changed nothing since asks for nothing new.
    if (seen.current?.children === children && seen.current.selection === selection) return;
    seen.current = { children, selection };
    const next = wordAsking(editor);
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

  /** For each key pressed in the box, before anything is done for it. */
  const onPress = useCallback((evt: KeyboardEvent) => {
    // Escape may change the text too, but never opens suggestions.
    pressed.current = !isKeyHotkey('escape', evt);
  }, []);
  /** For each change of the text, not of the caret alone. */
  const onTextChange = useCallback(() => {
    if (!pressed.current) return;
    pressed.current = false;
    lookUp();
  }, [lookUp]);
  /** For each key let go, but Escape. */
  const onRelease = useCallback(() => {
    pressed.current = false;
    lookUp();
  }, [lookUp]);
  const close = useCallback(() => setQuery(undefined), []);

  return { query, close, onPress, onTextChange, onRelease };
};
