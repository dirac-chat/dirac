import React from 'react';
import type { Editor } from 'slate';
import {
  AutocompletePrefix,
  EmoticonAutocomplete,
  RoomMentionAutocomplete,
  UserMentionAutocomplete,
} from '../../../components/editor';
import type { SuggestionsProps } from '../../../components/editor/autocomplete/suggestions';
import { CommandAutocomplete } from '../CommandAutocomplete';
import type { useSuggestionQuery } from '../useSuggestionQuery';

const LISTS = {
  [AutocompletePrefix.RoomMention]: RoomMentionAutocomplete,
  [AutocompletePrefix.UserMention]: UserMentionAutocomplete,
  [AutocompletePrefix.Emoticon]: EmoticonAutocomplete,
  [AutocompletePrefix.Command]: CommandAutocomplete,
};

type BoxSuggestionsProps = Omit<SuggestionsProps, 'query'> & {
  editor: Editor;
  query: ReturnType<typeof useSuggestionQuery>['query'];
};

/** What the word at the caret may mean, by the sign it begins with. */
export function Suggestions({ query, ...props }: BoxSuggestionsProps) {
  if (!query) return null;
  const List = LISTS[query.prefix];
  return <List query={query} {...props} />;
}
