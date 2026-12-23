import { useCallback, useEffect, useState } from 'react';
import {
  AsyncSearchHandler,
  AsyncSearchOption,
  KeptSearch,
  MatchQueryOption,
  NormalizeOption,
  matchQuery,
  normalize,
} from '../utils/AsyncSearch';

export type UseAsyncSearchOptions = AsyncSearchOption & {
  matchOptions?: MatchQueryOption;
  normalizeOptions?: NormalizeOption;
};

/** The text, or the texts, an item is found by. */
export type SearchItemStrGetter<TSearchItem extends object | string | number> = (
  searchItem: TSearchItem,
  query: string
) => string | string[];

type UseAsyncSearchResult<TSearchItem extends object | string | number> = {
  /** The query as it was compared (`normalize`). */
  query: string;
  items: TSearchItem[];
};

/** The first of an item's texts that matches the query, as it was compared. */
const matchingText = <TSearchItem extends object | string | number>(
  item: TSearchItem,
  query: string,
  getItemStr: SearchItemStrGetter<TSearchItem>,
  options?: UseAsyncSearchOptions
): string | undefined => {
  const texts = getItemStr(item, query);
  const list = Array.isArray(texts) ? texts : [texts];
  for (let i = 0; i < list.length; i += 1) {
    const text = normalize(list[i], options?.normalizeOptions);
    if (matchQuery(text, query, options?.matchOptions)) return text;
  }
  return undefined;
};

/** How well the query is found in a text, the best last. */
enum Closeness {
  None,
  Inside,
  WordStart,
  WholeWord,
}

// An underscore ends a word: it does in the names of emoji.
const isWordCharacter = (character: string | undefined): boolean =>
  character !== undefined && /[a-z0-9]/i.test(character);

const closenessOf = (text: string, query: string): Closeness => {
  const startsWord = isWordCharacter(query[0]);
  const endsWord = isWordCharacter(query[query.length - 1]);
  let best = Closeness.Inside;
  if (!startsWord) return best;
  for (let at = text.indexOf(query); at !== -1; at = text.indexOf(query, at + 1)) {
    if (!isWordCharacter(text[at - 1])) {
      if (endsWord && !isWordCharacter(text[at + query.length])) return Closeness.WholeWord;
      best = Closeness.WordStart;
    }
  }
  return best;
};

/**
 * The items, those closest to the query first: the query as a whole word,
 * then at the start of one, both the shorter text first, then inside one,
 * the earlier in the text first. Items that do not match come last, and
 * equal ones keep their order. The query must be normalized already.
 */
export const orderSearchItems = <TSearchItem extends object | string | number>(
  query: string,
  items: TSearchItem[],
  getItemStr: SearchItemStrGetter<TSearchItem>,
  options?: UseAsyncSearchOptions
): TSearchItem[] => {
  const ranked = items.map((item, index) => {
    const text = matchingText(item, query, getItemStr, options);
    if (text === undefined) return { item, index, closeness: Closeness.None, order: [0, 0] };
    const closeness = closenessOf(text, query);
    const place = text.indexOf(query);
    const order = closeness === Closeness.Inside ? [place, text.length] : [text.length, place];
    return { item, index, closeness, order };
  });
  ranked.sort(
    (a, b) =>
      b.closeness - a.closeness ||
      a.order[0] - b.order[0] ||
      a.order[1] - b.order[1] ||
      a.index - b.index
  );
  return ranked.map(({ item }) => item);
};

/**
 * Searches a list for what is typed: the result, which is undefined until
 * something is asked for, and the functions that ask and that clear it. When
 * the list, the getter, the options or the scope change, the same query runs
 * again, and the result stays until the new one is whole. They must be the
 * same objects from one render to the next, or the search never ends.
 *
 * A result is only given for the scope it was searched in (such as rooms or
 * spaces): what was found in another is never shown.
 */
export const useAsyncSearch = <TSearchItem extends object | string | number>(
  list: TSearchItem[],
  getItemStr: SearchItemStrGetter<TSearchItem>,
  options?: UseAsyncSearchOptions,
  scope?: unknown
): [UseAsyncSearchResult<TSearchItem> | undefined, AsyncSearchHandler, () => void] => {
  type Found = { scope: unknown; result: UseAsyncSearchResult<TSearchItem> };
  const [found, setFound] = useState<Found>();
  const [kept] = useState(() => new KeptSearch<TSearchItem, Found>(setFound));
  const normalizeOptions = options?.normalizeOptions;

  useEffect(() => {
    kept.source(
      list,
      (item, query) => matchingText(item, query, getItemStr, options) !== undefined,
      (items, query) => ({
        scope,
        result: { query, items: orderSearchItems(query, items, getItemStr, options) },
      }),
      options
    );
    return () => kept.stop();
  }, [kept, list, getItemStr, options, scope]);

  const reset = useCallback(() => kept.reset(), [kept]);
  const search: AsyncSearchHandler = useCallback(
    (query) => {
      const text = normalize(query, normalizeOptions);
      // Nothing but blanks asks for nothing.
      if (text === '') kept.reset();
      else kept.search(text);
    },
    [kept, normalizeOptions]
  );

  return [found && Object.is(found.scope, scope) ? found.result : undefined, search, reset];
};
