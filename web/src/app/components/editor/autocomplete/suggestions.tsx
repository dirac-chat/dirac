import React, { ReactNode, useCallback, useEffect } from 'react';
import { Box, MenuItem, Text, config } from 'folds';
import { Editor } from 'slate';
import {
  SearchItemStrGetter,
  UseAsyncSearchOptions,
  orderSearchItems,
  useAsyncSearch,
} from '../../../hooks/useAsyncSearch';
import { useKeyDown } from '../../../hooks/useKeyDown';
import { matchQuery, normalize } from '../../../utils/AsyncSearch';
import { onTabPress } from '../../../utils/keyboard';
import type { PieceElement } from '../slate';
import { endComposing } from '../heldText';
import { getPrevWorldRange, moveCursor, replaceWithElement } from '../utils';
import { AutocompleteMenu } from './AutocompleteMenu';
import type { AutocompleteQuery } from './autocompleteQuery';

/** What each list of suggestions is given. */
export type SuggestionsProps = {
  roomId: string;
  editor: Editor;
  query: AutocompleteQuery<string>;
  requestClose: () => void;
};

/** How many people, rooms or emoji are offered at once. */
export const MOST_OFFERED = 20;

type Suggested<TItem> = {
  /** What was found for the last text whose search is whole; undefined for the start list. */
  found: TItem[] | undefined;
  /**
   * The same for the text there is now. A quick Tab comes before the search
   * for it is whole, and must not take what was found for another.
   */
  findNow: () => TItem[] | undefined;
};

/**
 * Looks for the text of a query among the items. What was found last stays
 * until the next search is whole. `items`, `textsOf` and `options` must keep
 * their identity between renders, or the search never ends.
 */
export const useSuggested = <TItem extends object | string>(
  items: TItem[],
  textsOf: SearchItemStrGetter<TItem>,
  text: string,
  options: UseAsyncSearchOptions
): Suggested<TItem> => {
  const [result, search, forget] = useAsyncSearch(items, textsOf, options);
  const asked = normalize(text, options.normalizeOptions);

  useEffect(() => {
    if (asked) search(text);
    else forget();
  }, [asked, text, search, forget]);

  const found = asked ? result?.items : undefined;
  const findNow = () => {
    if (!asked || result?.query === asked) return found;
    const matching = items.filter((item) =>
      [textsOf(item, asked)]
        .flat()
        .some((one) =>
          matchQuery(normalize(one, options.normalizeOptions), asked, options.matchOptions)
        )
    );
    return orderSearchItems(asked, matching.slice(0, options.limit), textsOf, options);
  };
  return { found, findNow };
};

/** Puts a piece where the word stands, with a space behind it, and closes the list. */
export const useTake = ({
  editor,
  query: { range },
  requestClose,
}: Pick<SuggestionsProps, 'editor' | 'query' | 'requestClose'>) =>
  useCallback(
    (piece: PieceElement) => {
      // Drawn, the word can stand in another place than it was held for.
      const word = endComposing(editor) ? getPrevWorldRange(editor) : undefined;
      replaceWithElement(editor, word ?? range, piece);
      moveCursor(editor, true);
      requestClose();
    },
    [editor, range, requestClose]
  );

/**
 * The ID a text names that nobody here has: of the account's own server
 * unless it says another.
 */
export const idFromText = (sign: '@' | '#', text: string, server: string): string => {
  const named = text.startsWith(sign) ? text.slice(1) : text;
  const colon = named.indexOf(':');
  if (colon === -1) return `${sign}${named}:${server}`;
  return colon === named.length - 1 ? `${sign}${named}${server}` : `${sign}${named}`;
};

type SuggestionListProps = {
  heading: string;
  requestClose: () => void;
  /** What Tab does in the message box: takes the first suggestion. */
  onTab: () => void;
  /** The rows; without any there is no list. */
  children?: ReactNode;
};

/** The frame of the rows. While it is mounted, Tab does not leave the message box. */
export function SuggestionList({ heading, requestClose, onTab, children }: SuggestionListProps) {
  useKeyDown(window, (evt) => {
    // On a row, it takes that one.
    if (evt.target instanceof Element && evt.target.closest('[data-autocomplete-menu] button')) {
      return;
    }
    onTabPress(evt, onTab);
  });

  if (React.Children.count(children) === 0) return null;
  return (
    <AutocompleteMenu headerContent={heading} requestClose={requestClose}>
      {children}
    </AutocompleteMenu>
  );
}

type SuggestionProps = {
  onTake: () => void;
  before?: ReactNode;
  /** Beside the name, at the end of the row, whose place is kept when it is empty. */
  detail?: string;
  /** Under the name. */
  description?: string;
  children: ReactNode;
};

export function Suggestion({ onTake, before, detail, description, children }: SuggestionProps) {
  const name = (
    <Text style={{ flexGrow: 1 }} size="B400" truncate>
      {children}
    </Text>
  );
  return (
    <MenuItem
      as="button"
      type="button"
      radii="300"
      style={
        description
          ? { height: 'unset', paddingTop: config.space.S300, paddingBottom: config.space.S300 }
          : undefined
      }
      onClick={onTake}
      onKeyDown={(evt) => onTabPress(evt, onTake)}
      before={before}
      after={
        detail !== undefined && (
          <Text size="T200" priority="300" truncate>
            {detail}
          </Text>
        )
      }
    >
      {description ? (
        <Box grow="Yes" direction="Column" gap="100">
          {name}
          <Text size="T200" priority="300" truncate>
            {description}
          </Text>
        </Box>
      ) : (
        name
      )}
    </MenuItem>
  );
}
