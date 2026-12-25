import { BaseRange, Editor } from 'slate';

/** The signs that ask for suggestions at the start of a word. */
export enum AutocompletePrefix {
  RoomMention = '#',
  UserMention = '@',
  Emoticon = ':',
  Command = '/',
}

export const AUTOCOMPLETE_PREFIXES: readonly AutocompletePrefix[] = [
  AutocompletePrefix.RoomMention,
  AutocompletePrefix.UserMention,
  AutocompletePrefix.Emoticon,
  AutocompletePrefix.Command,
];

/** A word that asks for suggestions: where it stands, its sign, and what follows that. */
export type AutocompleteQuery<TPrefix extends string> = {
  range: BaseRange;
  prefix: TPrefix;
  text: string;
};

/** What the word in a range asks for; undefined when it begins with none of the signs. */
export const getAutocompleteQuery = <TPrefix extends string>(
  editor: Editor,
  queryRange: BaseRange,
  validPrefixes: readonly TPrefix[]
): AutocompleteQuery<TPrefix> | undefined => {
  const word = Editor.string(editor, queryRange);
  const prefix = validPrefixes.find((sign) => word.startsWith(sign));
  return prefix && { range: queryRange, prefix, text: word.slice(prefix.length) };
};
