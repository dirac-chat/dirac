export type NormalizeOption = {
  caseSensitive?: boolean;
  /**
   * Whether other forms of a letter count as the letter: full-width ones,
   * ligatures. An accent is the same letter however it is written.
   */
  normalizeUnicode?: boolean;
  ignoreWhitespace?: boolean;
};

export type MatchQueryOption = {
  /** Whether the query may be anywhere in the text, not only at its start. */
  contain?: boolean;
};

export type AsyncSearchOption = {
  /** The search stops at this many matches. */
  limit?: number;
};

export type MatchHandler<TSearchItem extends object | string | number> = (
  item: TSearchItem,
  query: string
) => boolean;

export type AsyncSearchHandler = (query: string) => void;

type ResultHandler<TSearchItem extends object | string | number> = (
  results: TSearchItem[],
  query: string
) => void;

/**
 * More accents on one letter than any language has (Unicode's own limit is
 * 30, too). The browser sorts them, and takes seconds for a name that is
 * nothing but accents. The two of `\uFF9E` and `\uFF9F` become accents then.
 */
const ENDLESS_ACCENTS = /([\p{M}\uFF9E\uFF9F]{30})[\p{M}\uFF9E\uFF9F]+/gu;

/** A text or a query as they are compared. */
export const normalize = (str: string, options?: NormalizeOption): string => {
  const { caseSensitive = false, normalizeUnicode = true, ignoreWhitespace = true } = options ?? {};
  let text = str.replace(ENDLESS_ACCENTS, '$1').normalize(normalizeUnicode ? 'NFKC' : 'NFC');
  if (!caseSensitive) text = text.toLowerCase();
  return ignoreWhitespace ? text.replace(/\s/g, '') : text;
};

export const matchQuery = (item: string, query: string, options?: MatchQueryOption): boolean =>
  options?.contain ? item.includes(query) : item.startsWith(query);

/** How long a search works before it lets the page do something else. */
const SLICE_MS = 8;

/**
 * Searches a list a slice at a time. Each search answers once, with all it
 * found, in the order of the list: a short list within the call, a long one
 * later. A search that is stopped, or replaced by the next, never answers.
 */
export const AsyncSearch = <TSearchItem extends object | string | number>(
  list: TSearchItem[],
  match: MatchHandler<TSearchItem>,
  onResult: ResultHandler<TSearchItem>,
  options?: AsyncSearchOption
): [AsyncSearchHandler, () => void] => {
  const limit = options?.limit ?? Infinity;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const stop = () => clearTimeout(timer);

  const search = (query: string) => {
    stop();
    const found: TSearchItem[] = [];
    let next = query === '' ? list.length : 0;
    const work = () => {
      const until = performance.now() + SLICE_MS;
      while (next < list.length && found.length < limit) {
        if (performance.now() > until) {
          timer = setTimeout(work, 0);
          return;
        }
        if (match(list[next], query)) found.push(list[next]);
        next += 1;
      }
      onResult(found, query);
    };
    work();
  };

  return [search, stop];
};

/**
 * A search that goes on over a list that changes. A new source is searched
 * for the same query, and what was published stays until the new result is
 * whole: only a reset takes it away.
 */
export class KeptSearch<TSearchItem extends object | string | number, TResult> {
  private readonly publish: (result: TResult | undefined) => void;

  private query: string | undefined;

  private current: [AsyncSearchHandler, () => void] | undefined;

  constructor(publish: (result: TResult | undefined) => void) {
    this.publish = publish;
  }

  source(
    list: TSearchItem[],
    match: MatchHandler<TSearchItem>,
    toResult: (items: TSearchItem[], query: string) => TResult,
    options?: AsyncSearchOption
  ): void {
    this.stop();
    this.current = AsyncSearch(
      list,
      match,
      (items, query) => this.publish(toResult(items, query)),
      options
    );
    if (this.query !== undefined) this.search(this.query);
  }

  search(query: string): void {
    this.query = query;
    this.current?.[0](query);
  }

  reset(): void {
    this.stop();
    this.query = undefined;
    this.publish(undefined);
  }

  stop(): void {
    this.current?.[1]();
  }
}
