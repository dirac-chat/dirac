// The results a search shows, held for as long as its query stays the same.
//
// A store belongs to one query (its words, scope, filters and order) and
// only ever grows: what an answer of either search brings is merged into it,
// a row it already holds being updated where it stands. Nothing a search
// answers, fails or is still loading can take a row out or empty the store:
// its interface has no way to. A row goes only when its message is deleted
// (`redact`) or its room is left (`leaveRoom`). A new query gets a new store.
import type { RoomSummary } from '../../../../backend/protocol.gen';
import type { ResultItem } from '../../message-search/useMessageSearch';
import type { MergeRow } from './mergeSearch';

/** Which way a store lays its rows out, fixed for its query. */
export type StoreOrder = 'newest' | 'oldest' | 'rank';

/** A row as the list shows it. */
export type StoredRow = Readonly<{
  /** The message the row shows: an edit's row is its message's. */
  key: string;
  roomId: string;
  item: ResultItem;
  /** The search that found it: 0 this device's index, 1 the homeserver. */
  side: number;
}>;

/**
 * What a search said of itself in its latest answer: whether it has more to
 * give and whether its rooms' history is still being fetched. Read from
 * answers only, never from a request in flight, so a refresh does not
 * change it until the refresh answers.
 */
export type SideFacts = Readonly<{ answered: boolean; more: boolean; filling: boolean }>;

const NO_ANSWER: SideFacts = { answered: false, more: true, filling: false };

/** The message a result shows: an edit stands for the message it edits. */
export const rowKey = (item: ResultItem): string => {
  const relation = item.event.content?.['m.relates_to'] as
    | { rel_type?: string; event_id?: string }
    | undefined;
  return relation?.rel_type === 'm.replace' && typeof relation.event_id === 'string'
    ? relation.event_id
    : item.event.event_id;
};

type Entry = { row: StoredRow; ts: number; seq: number; place: number };

export class ResultStore {
  /** The query the store holds the results of. */
  readonly identity: string;

  readonly order: StoreOrder;

  readonly #entries = new Map<string, Entry>();

  /** The entries in the list's order, kept sorted as rows come in. */
  readonly #ordered: Entry[] = [];

  #view: readonly StoredRow[] = [];

  readonly #highlights = new Set<string>();

  #highlightView: string[] = [];

  readonly #sides: SideFacts[] = [NO_ANSWER, NO_ANSWER];

  #settled = false;

  /** Rooms of the rows as last known, for rows whose room is gone from the list of rooms. */
  readonly #rooms = new Map<string, RoomSummary>();

  /** Per room, the change of its events up to which its rows were checked. */
  readonly #followed = new Map<string, number>();

  readonly #checkedAnswers = new WeakSet<object>();

  /**
   * Every result merged so far: an answer merged again (a search's pages
   * are merged on every render) brings nothing new, and never puts back
   * what a later answer or a reread updated. By room: one joined again
   * begins anew.
   */
  readonly #merged = new Map<string, WeakSet<ResultItem>>();

  /**
   * Messages deleted and rooms left: answers read before the deletion or
   * the leave may still hold their rows, and never bring them back.
   */
  readonly #deleted = new Set<string>();

  readonly #left = new Set<string>();

  #seq = 0;

  #version = 0;

  readonly #listeners = new Set<() => void>();

  constructor(identity: string, order: StoreOrder) {
    this.identity = identity;
    this.order = order;
  }

  /** Rises with every change; the list renders again when it does. */
  get version(): number {
    return this.#version;
  }

  /** The rows, in the list's order. The same array until the next change. */
  get rows(): readonly StoredRow[] {
    return this.#view;
  }

  get size(): number {
    return this.#entries.size;
  }

  /** The words to highlight. The same array until the next change. */
  get highlights(): string[] {
    return this.#highlightView;
  }

  has(key: string): boolean {
    return this.#entries.has(key);
  }

  side(index: number): SideFacts {
    return this.#sides[index] ?? NO_ANSWER;
  }

  /**
   * Whether every search the query asked has answered (or failed) at least
   * once: an empty store is then a final "nothing found", and stays one
   * while the searches are read again.
   */
  get settled(): boolean {
    return this.#settled;
  }

  /** Whether the store has something to show in place of the list before it. */
  get answered(): boolean {
    return this.#settled || this.#entries.size > 0;
  }

  /** Whether any search said it has more to give, or more may come in. */
  get more(): boolean {
    return this.#sides.some((side) => side.answered && (side.more || side.filling));
  }

  get filling(): boolean {
    return this.#sides.some((side) => side.answered && side.filling);
  }

  roomOf(roomId: string): RoomSummary | undefined {
    return this.#rooms.get(roomId);
  }

  /** The rooms that have rows. */
  roomIds(): string[] {
    return [...new Set(this.#ordered.map(({ row }) => row.roomId))];
  }

  followed(roomId: string): number | undefined {
    return this.#followed.get(roomId);
  }

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  getVersion = (): number => this.#version;

  /**
   * Adds the rows not held yet, each where its order puts it, and updates
   * those held where they stand: a row's place is decided once, as it first
   * comes in.
   */
  merge(rows: readonly MergeRow[], highlights: readonly string[] = []): void {
    let changed = false;
    rows.forEach((incoming) => {
      const key = rowKey(incoming.item);
      if (this.#deleted.has(key) || this.#left.has(incoming.roomId)) return;
      const merged = this.#merged.get(incoming.roomId) ?? new WeakSet<ResultItem>();
      if (merged.has(incoming.item)) return;
      merged.add(incoming.item);
      this.#merged.set(incoming.roomId, merged);
      const held = this.#entries.get(key);
      if (held) {
        held.row = { ...held.row, item: incoming.item };
        changed = true;
        return;
      }
      this.#seq += 1;
      const entry: Entry = {
        row: { key, roomId: incoming.roomId, item: incoming.item, side: incoming.side },
        ts: incoming.item.event.origin_server_ts,
        seq: this.#seq,
        place: incoming.place ?? Number.MAX_SAFE_INTEGER,
      };
      this.#entries.set(key, entry);
      this.#ordered.splice(this.#placeOf(entry), 0, entry);
      changed = true;
    });
    highlights.forEach((word) => {
      if (this.#highlights.has(word)) return;
      this.#highlights.add(word);
      this.#highlightView = [...this.#highlights];
      changed = true;
    });
    if (changed) this.#changed(true);
  }

  /**
   * Records what a search said of itself as it answered. Once a search said
   * it has nothing more, the store holds all it found: a later answer read
   * anew from its first page (the index's state moved) does not make the
   * list say more is coming. History still being fetched does.
   */
  answer(side: number, facts: Omit<SideFacts, 'answered'>): void {
    const was = this.side(side);
    const more = facts.more && !(was.answered && !was.more);
    if (was.answered && was.more === more && was.filling === facts.filling) return;
    this.#sides[side] = { answered: true, more, filling: facts.filling };
    this.#changed(false);
  }

  /** Every search asked has answered or failed once. Never undone. */
  settle(): void {
    if (this.#settled) return;
    this.#settled = true;
    this.#changed(false);
  }

  /** Keeps a room as last known, for its rows to show it. */
  knowRoom(room: RoomSummary): void {
    if (this.#rooms.get(room.roomId) === room) return;
    this.#rooms.set(room.roomId, room);
  }

  /**
   * The change up to which a room's rows were checked, as its change stream
   * counts: a stream opened again counts from 0.
   */
  follow(roomId: string, seq: number): void {
    this.#followed.set(roomId, seq);
  }

  /**
   * Per room, the change up to which a search's answer checked the rows it
   * brought (`seen`): changes after it are looked into, even those followed
   * already. Taken once per answer.
   */
  checkedUpTo(answer: object, seen: Readonly<Record<string, number>> | undefined): void {
    if (this.#checkedAnswers.has(answer)) return;
    this.#checkedAnswers.add(answer);
    Object.entries(seen ?? {}).forEach(([roomId, seq]) => {
      const followed = this.#followed.get(roomId);
      if (followed === undefined || seq < followed) this.#followed.set(roomId, seq);
    });
  }

  /** The message was deleted: its row goes. */
  redact(key: string): void {
    this.#deleted.add(key);
    const entry = this.#entries.get(key);
    if (!entry) return;
    this.#entries.delete(key);
    this.#ordered.splice(this.#ordered.indexOf(entry), 1);
    this.#changed(true);
  }

  /** The room was left: its rows go. */
  leaveRoom(roomId: string): void {
    this.#left.add(roomId);
    const gone = this.#ordered.filter(({ row }) => row.roomId === roomId);
    if (gone.length === 0) return;
    gone.forEach((entry) => {
      this.#entries.delete(entry.row.key);
      this.#ordered.splice(this.#ordered.indexOf(entry), 1);
    });
    this.#changed(true);
  }

  /** Rooms left before that are joined now: what is found in them shows again. */
  rejoin(joined: (roomId: string) => boolean): void {
    const back = [...this.#left].filter(joined);
    if (back.length === 0) return;
    back.forEach((roomId) => {
      this.#left.delete(roomId);
      this.#merged.delete(roomId);
    });
    this.#changed(false);
  }

  /** Where a new entry goes: after every entry its order puts before it. */
  #placeOf(entry: Entry): number {
    const before = (a: Entry, b: Entry): boolean => {
      // By relevance: each search's best first, one from each in turn.
      if (this.order === 'rank') {
        if (a.place !== b.place) return a.place < b.place;
        if (a.row.side !== b.row.side) return a.row.side < b.row.side;
        return a.seq < b.seq;
      }
      if (a.ts !== b.ts) return this.order === 'newest' ? a.ts > b.ts : a.ts < b.ts;
      return a.seq < b.seq;
    };
    let low = 0;
    let high = this.#ordered.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (before(this.#ordered[mid], entry)) low = mid + 1;
      else high = mid;
    }
    return low;
  }

  #changed(rows: boolean): void {
    if (rows) this.#view = Object.freeze(this.#ordered.map(({ row }) => row));
    this.#version += 1;
    this.#listeners.forEach((listener) => listener());
  }
}

/** The searches' stores kept, the latest used last. */
const MAX_STORES = 12;
const stores = new Map<string, ResultStore>();
/** Per list (a login's full page or column), the store it showed last. */
const shownStores = new Map<string, ResultStore>();

/** The store of a query: the one kept, else a new one. */
export const storeFor = (identity: string, order: StoreOrder): ResultStore => {
  const kept = stores.get(identity);
  if (kept) {
    stores.delete(identity);
    stores.set(identity, kept);
    return kept;
  }
  const made = new ResultStore(identity, order);
  stores.set(identity, made);
  const shown = new Set(shownStores.values());
  [...stores.entries()].forEach(([key, store]) => {
    if (stores.size > MAX_STORES && !shown.has(store) && store !== made) stores.delete(key);
  });
  return made;
};

/** The store a list showed last, kept on screen while a new query has not answered. */
export const lastShownStore = (list: string): ResultStore | undefined => shownStores.get(list);

export const showStore = (list: string, store: ResultStore): void => {
  shownStores.set(list, store);
};

/** A list opens for another query: it showed nothing yet. */
export const forgetShown = (list: string): void => {
  shownStores.delete(list);
};

/**
 * Forgets the stores of an account, or of one of its logins: identities
 * and lists begin with the account and the login.
 */
export const dropStores = (account: string, slot?: string): void => {
  const prefix = slot === undefined ? `${account}\n` : `${account}\n${slot}\n`;
  [...stores.keys()].forEach((key) => {
    if (key.startsWith(prefix)) stores.delete(key);
  });
  [...shownStores.keys()].forEach((key) => {
    if (key.startsWith(prefix)) shownStores.delete(key);
  });
};
