import { useCallback, useEffect, useState } from 'react';
import {
  MatchHandler,
  KeptSearch,
  AsyncSearchHandler,
  AsyncSearchOption,
  MatchQueryOption,
  NormalizeOption,
  normalize,
  matchQuery,
} from '../utils/AsyncSearch';
import { sanitizeForRegex } from '../utils/regex';

export type UseAsyncSearchOptions = AsyncSearchOption & {
  matchOptions?: MatchQueryOption;
  normalizeOptions?: NormalizeOption;
};

export type SearchItemStrGetter<TSearchItem extends object | string | number> = (
  searchItem: TSearchItem,
  query: string
) => string | string[];

export type UseAsyncSearchResult<TSearchItem extends object | string | number> = {
  query: string;
  items: TSearchItem[];
};

type ScopedResult<TSearchItem extends object | string | number> =
  UseAsyncSearchResult<TSearchItem> & { scope: unknown };

export type SearchResetHandler = () => void;

const performMatch = (
  target: string | string[],
  query: string,
  options?: UseAsyncSearchOptions
): string | undefined => {
  if (Array.isArray(target)) {
    const matchTarget = target.find((i) =>
      matchQuery(normalize(i, options?.normalizeOptions), query, options?.matchOptions)
    );
    return matchTarget ? normalize(matchTarget, options?.normalizeOptions) : undefined;
  }

  const normalizedTargetStr = normalize(target, options?.normalizeOptions);
  const matches = matchQuery(normalizedTargetStr, query, options?.matchOptions);
  return matches ? normalizedTargetStr : undefined;
};

export const orderSearchItems = <TSearchItem extends object | string | number>(
  query: string,
  items: TSearchItem[],
  getItemStr: SearchItemStrGetter<TSearchItem>,
  options?: UseAsyncSearchOptions
): TSearchItem[] => {
  const orderedItems: TSearchItem[] = Array.from(items);

  // we will consider "_" as word boundary char.
  // because in more use-cases it is used. (like: emojishortcode)
  const boundaryRegex = new RegExp(`(\\b|_)${sanitizeForRegex(query)}`);
  const perfectBoundaryRegex = new RegExp(`(\\b|_)${sanitizeForRegex(query)}(\\b|_)`);

  orderedItems.sort((i1, i2) => {
    const str1 = performMatch(getItemStr(i1, query), query, options);
    const str2 = performMatch(getItemStr(i2, query), query, options);

    if (str1 === undefined && str2 === undefined) return 0;
    if (str1 === undefined) return 1;
    if (str2 === undefined) return -1;

    let points1 = 0;
    let points2 = 0;

    // short string should score more
    const pointsToSmallStr = (points: number) => {
      if (str1.length < str2.length) points1 += points;
      else if (str2.length < str1.length) points2 += points;
    };
    pointsToSmallStr(1);

    // closes query match should score more
    const indexIn1 = str1.indexOf(query);
    const indexIn2 = str2.indexOf(query);
    if (indexIn1 < indexIn2) points1 += 2;
    else if (indexIn2 < indexIn1) points2 += 2;
    else pointsToSmallStr(2);

    // query match word start on boundary should score more
    const boundaryIn1 = str1.match(boundaryRegex);
    const boundaryIn2 = str2.match(boundaryRegex);
    if (boundaryIn1 && boundaryIn2) pointsToSmallStr(4);
    else if (boundaryIn1) points1 += 4;
    else if (boundaryIn2) points2 += 4;

    // query match word start and end on boundary should score more
    const perfectBoundaryIn1 = str1.match(perfectBoundaryRegex);
    const perfectBoundaryIn2 = str2.match(perfectBoundaryRegex);
    if (perfectBoundaryIn1 && perfectBoundaryIn2) pointsToSmallStr(8);
    else if (perfectBoundaryIn1) points1 += 8;
    else if (perfectBoundaryIn2) points2 += 8;

    return points2 - points1;
  });

  return orderedItems;
};

/**
 * A list filter. The result is kept per query: when `list` (or how it is
 * matched) changes, the same query runs over the new list and its complete
 * result replaces the old one in one step (`KeptSearch`). The result is
 * never cleared nor shown in part because the data changed; only the reset
 * handler, the user's own act, clears it.
 *
 * `scope` names which list the user chose, where they can choose (a kind of
 * room, say): a result of another scope is never returned, from the render
 * the scope changes in, while the new scope's result is on its way.
 */
export const useAsyncSearch = <TSearchItem extends object | string | number>(
  list: TSearchItem[],
  getItemStr: SearchItemStrGetter<TSearchItem>,
  options?: UseAsyncSearchOptions,
  scope?: unknown
): [UseAsyncSearchResult<TSearchItem> | undefined, AsyncSearchHandler, SearchResetHandler] => {
  const [result, setResult] = useState<ScopedResult<TSearchItem>>();
  const [kept] = useState(() => new KeptSearch<TSearchItem, ScopedResult<TSearchItem>>(setResult));

  useEffect(() => {
    const handleMatch: MatchHandler<TSearchItem> = (item, query) =>
      typeof performMatch(getItemStr(item, query), query, options) === 'string';
    kept.source(
      list,
      handleMatch,
      (items, query) => ({
        query,
        items: orderSearchItems(query, items, getItemStr, options),
        scope,
      }),
      options
    );
  }, [kept, list, options, getItemStr, scope]);

  useEffect(() => () => kept.stop(), [kept]);

  const normalizeOptions = options?.normalizeOptions;
  const searchHandler: AsyncSearchHandler = useCallback(
    (query) => kept.search(normalize(query, normalizeOptions)),
    [kept, normalizeOptions]
  );

  const resetHandler: SearchResetHandler = useCallback(() => kept.reset(), [kept]);

  const shown = result && Object.is(result.scope, scope) ? result : undefined;
  return [shown, searchHandler, resetHandler];
};
