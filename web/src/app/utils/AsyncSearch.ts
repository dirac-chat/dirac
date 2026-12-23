/** What a list can be made of to be searched. */
type SearchItem = object | string | number;

type Switches<TName extends string> = Partial<Record<TName, boolean>>;

/**
 * How texts are compared. Left out, `caseSensitive` is off and the others are
 * on. With `normalizeUnicode` full-width letters and ligatures count as the
 * letters they stand for; an accent is the same however it is written.
 */
export type NormalizeOption = Switches<'caseSensitive' | 'normalizeUnicode' | 'ignoreWhitespace'>;

/** With `contain` a query may be anywhere in a text, not only at its start. */
export type MatchQueryOption = Switches<'contain'>;

/** A search ends once it has found `limit` items. */
export type AsyncSearchOption = Partial<Record<'limit', number>>;

export type MatchHandler<TSearchItem extends SearchItem> = (
  item: TSearchItem,
  query: string
) => boolean;

export type AsyncSearchHandler = (query: string) => void;

/**
 * More accents on one letter than any language has (Unicode's own limit is
 * 30, too). The browser sorts them, and takes seconds for a name that is
 * nothing but accents. The two of `\uFF9E` and `\uFF9F` become accents then.
 */
const ENDLESS_ACCENTS = /([\p{M}\uFF9E\uFF9F]{30})[\p{M}\uFF9E\uFF9F]+/gu;

/**
 * The letter i as Turkish writes it, in lower case: without its dot, and with
 * the one its capital had. Whoever types it on another keyboard, or with
 * another language set, types a plain one.
 */
const TURKISH_I = /\u0131|i\u0307/g;

/** A text or a query as they are compared. */
export const normalize = (str: string, options?: NormalizeOption): string => {
  const { caseSensitive = false, normalizeUnicode = true, ignoreWhitespace = true } = options ?? {};
  let text = str.replace(ENDLESS_ACCENTS, '$1').normalize(normalizeUnicode ? 'NFKC' : 'NFC');
  if (!caseSensitive) text = text.toLowerCase().replace(TURKISH_I, 'i');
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
export const AsyncSearch = <TSearchItem extends SearchItem>(
  list: TSearchItem[],
  match: MatchHandler<TSearchItem>,
  onResult: (results: TSearchItem[], query: string) => void,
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
export class KeptSearch<TSearchItem extends SearchItem, TResult> {
  /** What was asked for last, and not reset since. */
  private asked?: string;

  /** Searches the present list, once there is one. */
  private begin?: AsyncSearchHandler;

  /** Ends the search that runs, if one does. */
  private end?: () => void;

  private readonly publish: (result: TResult | undefined) => void;

  constructor(publish: (result: TResult | undefined) => void) {
    this.publish = publish;
  }

  source(
    list: TSearchItem[],
    match: MatchHandler<TSearchItem>,
    toResult: (items: TSearchItem[], query: string) => TResult,
    options?: AsyncSearchOption
  ): void {
    this.begin = (asked) => {
      const answer = (items: TSearchItem[]) => this.publish(toResult(items, asked));
      const [start, end] = AsyncSearch(list, match, answer, options);
      this.end = end;
      start(asked);
    };
    this.renew(this.asked);
  }

  search(query: string): void {
    this.renew(query);
  }

  reset(): void {
    this.renew(undefined);
    this.publish(undefined);
  }

  stop(): void {
    this.end?.();
  }

  /** Puts a search for `query`, or none, in the place of the one that runs. */
  private renew(query: string | undefined): void {
    this.stop();
    this.asked = query;
    if (query !== undefined) this.begin?.(query);
  }
}
