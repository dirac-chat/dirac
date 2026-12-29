// Where a search was left, for the way back to it from a result opened in
// its room. Two layers:
//
// - In memory, for Back within the running app: the list's scroll offset
//   and measured rows, and where the open results' rooms' changes stood, by
//   the search's address. The pages themselves stay in the query cache. A
//   search shown again from here is shown as it was, without a fetch.
// - In the address, the cursor `at`: the event at the top of the list when
//   scrolling stopped, or the result opened. It covers what memory does not:
//   a reload, a restart of the app, a copied link. The search then reads its
//   pages again until that event is among them, and opens there.
import type { VirtualItem } from '@tanstack/react-virtual';
import { atShownEntry } from '../../state/historySteps';

/** The address parameter holding the cursor. */
export const CURSOR_PARAM = 'at';

/**
 * How many pages a search loads at most to reach its cursor: past them it
 * stays at its top, as before.
 */
export const CURSOR_PAGES = 10;

/** How long a search's pages stay in memory unseen: longer than a visit to a room. */
export const SEARCH_KEEP_MS = 30 * 60_000;

/** A row of the list and how far below the list's top it stood. */
export type PlaceAnchor = { eventId: string; offset: number };

export type SearchPlace = {
  scrollTop: number;
  /**
   * The top row on screen: the place as the eye sees it, which holds while
   * rows above it change height as they are drawn again.
   */
  anchor?: PlaceAnchor;
  measurements: VirtualItem[];
  /** Lets go of what was kept for it: the rooms' change streams. */
  release?: () => void;
};

/** The last few searches left. */
const MAX_PLACES = 5;
const places = new Map<string, SearchPlace>();

/**
 * Names a search: its account and login, its page and its address without
 * the cursor, which moves as it is scrolled.
 */
export const placeKey = (
  account: string,
  slot: string | undefined,
  path: string,
  params: URLSearchParams
): string => {
  const rest = new URLSearchParams(params);
  rest.delete(CURSOR_PARAM);
  rest.sort();
  return [account, slot ?? '', path, rest.toString()].join('\n');
};

export const placeOf = (key: string): SearchPlace | undefined => places.get(key);

/** Keeps where the search `key` was left, as the latest; the oldest go. */
export const keepPlace = (key: string, place: SearchPlace): void => {
  const old = places.get(key);
  places.delete(key);
  if (old && old !== place) old.release?.();
  places.set(key, place);
  while (places.size > MAX_PLACES) {
    const [oldest, kept] = places.entries().next().value as [string, SearchPlace];
    places.delete(oldest);
    kept.release?.();
  }
};

/** This run of the app: the history's entries outlast it, what was asked in it does not. */
const RUN = `${Date.now()}-${Math.random()}`;
let asks = 0;
let asksTaken = 0;

/**
 * The state of the history entry a search is opened with when a person starts
 * it (Enter, whatever the words): it is read anew, also where the same search
 * is on screen or kept in memory. Going back to the entry later is no new
 * start: each counts once (`takeSearchStart`).
 */
export const searchStart = (): { searchStart: { run: string; ask: number } } => {
  asks += 1;
  return { searchStart: { run: RUN, ask: asks } };
};

/** The start an entry's state holds, while no list took it yet. */
export const newSearchStart = (state: unknown): number | undefined => {
  const start = (state as { searchStart?: { run?: string; ask?: number } } | null)?.searchStart;
  if (start?.run !== RUN || typeof start.ask !== 'number' || start.ask <= asksTaken) {
    return undefined;
  }
  return start.ask;
};

export const takeSearchStart = (ask: number): void => {
  asksTaken = Math.max(asksTaken, ask);
};

/** Forgets the places of an account's searches, or of one of its logins. */
export const dropPlaces = (account: string, slot?: string): void => {
  [...places.entries()].forEach(([key, place]) => {
    const [owner, login] = key.split('\n');
    if (owner !== account || (slot !== undefined && login !== slot)) return;
    places.delete(key);
    place.release?.();
  });
};

/**
 * The address `href` with the cursor set to `eventId`, or without one. Only
 * the cursor changes: the rest of the address keeps its own spelling.
 */
export const withCursor = (href: string, eventId: string | undefined): string => {
  const cursor = (query: string) => {
    const kept = query
      .split('&')
      .filter((part) => part !== '' && !part.startsWith(`${CURSOR_PARAM}=`));
    if (eventId) kept.push(`${CURSOR_PARAM}=${encodeURIComponent(eventId)}`);
    return kept.length > 0 ? `?${kept.join('&')}` : '';
  };
  const hashAt = href.indexOf('#');
  const base = hashAt < 0 ? href : href.slice(0, hashAt);
  const hash = hashAt < 0 ? '' : href.slice(hashAt);
  // The hash router keeps the address, and its search, in the hash.
  if (hash.startsWith('#/')) {
    const [path, query = ''] = hash.split('?');
    return `${base}${path}${cursor(query)}`;
  }
  const [path, query = ''] = base.split('?');
  return `${path}${cursor(query)}${hash}`;
};

/**
 * Writes the cursor into the current history entry, keeping its state: no
 * new entry, no navigation, nothing shown again.
 */
export const writeCursor = (eventId: string | undefined): void => {
  // On its way elsewhere, the browser would write it into the entry it passes.
  if (!atShownEntry()) return;
  const next = withCursor(window.location.href, eventId);
  if (next !== window.location.href) window.history.replaceState(window.history.state, '', next);
};

/**
 * Whether the message search box should take focus as the search mounts: only
 * on a fresh search with no query, active filters, or saved place yet, so
 * returning to results does not bring the soft keyboard up over them.
 */
export const shouldAutoFocusSearch = ({
  term,
  hasFilters,
  restored,
  cursor,
}: {
  term?: string;
  hasFilters: boolean;
  restored: boolean;
  cursor?: string;
}): boolean => !term && !hasFilters && !restored && !cursor;

/**
 * The row of `opened`, else the top row on screen, in the scrolling list
 * `scroll`, and where it stands.
 */
export const topRow = (scroll: HTMLElement, opened?: string): PlaceAnchor | undefined => {
  const { top } = scroll.getBoundingClientRect();
  const rows = [...scroll.querySelectorAll('[data-testid="search-result"]')];
  const row =
    rows.find((candidate) => opened && candidate.getAttribute('data-event-id') === opened) ??
    rows.find((candidate) => candidate.getBoundingClientRect().bottom > top + 1);
  const eventId = row?.getAttribute('data-event-id');
  return row && eventId ? { eventId, offset: row.getBoundingClientRect().top - top } : undefined;
};
