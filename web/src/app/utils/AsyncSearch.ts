export type NormalizeOption = {
  caseSensitive?: boolean;
  normalizeUnicode?: boolean;
  ignoreWhitespace?: boolean;
};

export type MatchQueryOption = {
  contain?: boolean;
};

export type AsyncSearchOption = {
  limit?: number;
};

export type MatchHandler<TSearchItem extends object | string | number> = (
  item: TSearchItem,
  query: string
) => boolean;
export type ResultHandler<TSearchItem extends object | string | number> = (
  results: TSearchItem[],
  query: string
) => void;

export type AsyncSearchHandler = (query: string) => void;
export type TerminateAsyncSearch = () => void;

export const normalize = (str: string, options?: NormalizeOption) => {
  let nStr = str.normalize(options?.normalizeUnicode ?? true ? 'NFKC' : 'NFC');
  if (!options?.caseSensitive) nStr = nStr.toLocaleLowerCase();
  if (options?.ignoreWhitespace ?? true) nStr = nStr.replace(/\s/g, '');
  return nStr;
};

export const matchQuery = (item: string, query: string, options?: MatchQueryOption): boolean => {
  if (options?.contain) return item.indexOf(query) !== -1;
  return item.startsWith(query);
};

/**
 * Runs one search at a time over `list`, in slices of about 8 ms so that a
 * long list never holds the page. `onResult` is called once per search, with
 * the complete result, and never with a part of it: a list that is searched
 * again for a query already answered keeps showing the old answer until the
 * new one is whole (see `KeptSearch`).
 */
export const AsyncSearch = <TSearchItem extends object | string | number>(
  list: TSearchItem[],
  match: MatchHandler<TSearchItem>,
  onResult: ResultHandler<TSearchItem>,
  options?: AsyncSearchOption
): [AsyncSearchHandler, TerminateAsyncSearch] => {
  let session = 0;
  let scheduled: ReturnType<typeof setTimeout> | undefined;

  const terminateSearch: TerminateAsyncSearch = () => {
    session += 1;
    if (scheduled !== undefined) clearTimeout(scheduled);
    scheduled = undefined;
  };

  const search: AsyncSearchHandler = (query: string) => {
    terminateSearch();
    const own = session;
    const found: TSearchItem[] = [];
    if (query === '') {
      onResult(found, query);
      return;
    }
    let index = 0;
    const slice = () => {
      scheduled = undefined;
      if (own !== session) return;
      const start = performance.now();
      for (; index < list.length; index += 1) {
        if (match(list[index], query)) {
          found.push(list[index]);
          if (typeof options?.limit === 'number' && found.length >= options.limit) {
            index = list.length;
            break;
          }
        }
        if (performance.now() - start > 8 && index + 1 < list.length) {
          index += 1;
          scheduled = setTimeout(slice, 1);
          return;
        }
      }
      onResult(found, query);
    };
    slice();
  };

  return [search, terminateSearch];
};

/**
 * The search behind a list filter. It keeps its last complete result until
 * the next complete one replaces it: a change of the list (a room renamed, a
 * member joined, a pack loaded) searches the new list for the same query and
 * swaps the answer in whole, so the shown result never empties, flashes the
 * unfiltered list or grows piece by piece because the data moved. Only
 * `reset` (the user cleared the query) takes the result away.
 */
export class KeptSearch<TSearchItem extends object | string | number, TResult> {
  private query: string | undefined;

  private run: [AsyncSearchHandler, TerminateAsyncSearch] | undefined;

  private readonly publish: (result: TResult | undefined) => void;

  constructor(publish: (result: TResult | undefined) => void) {
    this.publish = publish;
  }

  /** A new list, or a new way of matching it: the current query runs again. */
  source(
    list: TSearchItem[],
    match: MatchHandler<TSearchItem>,
    toResult: (items: TSearchItem[], query: string) => TResult,
    options?: AsyncSearchOption
  ): void {
    this.run?.[1]();
    this.run = AsyncSearch(
      list,
      match,
      (items, query) => this.publish(toResult(items, query)),
      options
    );
    if (this.query !== undefined) this.run[0](this.query);
  }

  search(query: string): void {
    this.query = query;
    this.run?.[0](query);
  }

  reset(): void {
    this.query = undefined;
    this.run?.[1]();
    this.publish(undefined);
  }

  stop(): void {
    this.run?.[1]();
  }
}
