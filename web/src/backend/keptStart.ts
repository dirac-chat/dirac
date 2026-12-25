import type { AccountSummary, Capability, RoomSummary, Session, SpaceNode } from './protocol.gen';
import { PROTOCOL_VERSION } from './protocol.gen';
import type { Replica } from './replica';

/**
 * What the browser's page shows before any worker runs: each account's room
 * list and spaces as they last were. The account's backend keeps them, one
 * database beside the login's stores (`account/first_screen.rs`, and
 * `firstScreenWrite` in `host-web/src/glue.js`); the page only reads, and
 * writes nothing. The accounts themselves are those of the registry, which
 * the hub commits before anything of an account goes: a list of an account
 * that was signed out, or is being, is not read.
 */

const APP_DATABASE = 'dirac-app';
const APP_STORE = 'values';
const REGISTRY = 'registry';
const CLEARING = 'clearing/';
const FIRST_SCREEN = '::first-screen';
const HEAD = 'head';
const ROOMS = 'rooms';

/** The registry as far as the page reads it (`Registry`, `Entry` in `app.rs`). */
type Registry = {
  accounts: Array<{
    slot: string;
    user_id: string | null;
    label: string | null;
    attempt?: string;
  }>;
  last_active: string | null;
};

/** What an entry has while something else than running it is under way. */
const UNDER_WAY = ['stranded', 'cleanup', 'removing', 'takeover', 'deletion', 'resume'];

type Head = {
  protocol: number;
  account: AccountSummary;
  session: Session;
  capabilities: Capability[];
  spaces: SpaceNode[];
  arranged: Record<string, unknown>;
};

export type KeptAccount = Head & { rooms: RoomSummary[] };

export type KeptStart = {
  /** Every account of the registry, as the hub lists them at a start. */
  accounts: AccountSummary[];
  lastActive: string | undefined;
  capabilities: Capability[];
  /** The accounts whose list was kept, the one that opens among them. */
  kept: KeptAccount[];
};

/** Opens a database that is there. One that is not is not made. */
const openThere = (name: string): Promise<IDBDatabase | undefined> =>
  new Promise((resolve, reject) => {
    const request = indexedDB.open(name);
    request.onupgradeneeded = () => {
      // Deleted a moment ago: made by this, and not to stay.
      request.transaction?.abort();
    };
    request.onsuccess = () => {
      const database = request.result;
      // Whoever deletes it does not wait for this page.
      database.onversionchange = () => database.close();
      resolve(database);
    };
    request.onerror = () => {
      if (request.error?.name === 'AbortError') resolve(undefined);
      else reject(request.error);
    };
  });

const asked = <T>(request: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

const readFrom = async <T>(
  name: string,
  stores: string[],
  read: (transaction: IDBTransaction) => Promise<T>
): Promise<T | undefined> => {
  const database = await openThere(name);
  if (!database) return undefined;
  try {
    return await read(database.transaction(stores, 'readonly'));
  } finally {
    database.close();
  }
};

const readRecord = (name: string): Promise<KeptAccount | undefined> =>
  readFrom(name, [HEAD, ROOMS], async (transaction) => {
    // Both asked at once, in one transaction: one state of the record.
    const [head, rooms] = await Promise.all([
      asked(transaction.objectStore(HEAD).get(HEAD)),
      asked(transaction.objectStore(ROOMS).getAll()),
    ]);
    const made = JSON.parse(head as string) as Head;
    if (made.protocol !== PROTOCOL_VERSION) return undefined;
    // One text for all of them: one parse is quicker than one for each.
    return { ...made, rooms: JSON.parse(`[${(rooms as string[]).join(',')}]`) };
  });

/** The databases of the lists kept for `slot`: one for each login's stores. */
const recordsOf = (names: string[], slot: string): string[] =>
  names.filter(
    (name) =>
      name.endsWith(FIRST_SCREEN) &&
      (name === `dirac-${slot}${FIRST_SCREEN}` || name.startsWith(`dirac-${slot}:`))
  );

/** What the hub lists of an account that has not started yet (`Entry::summary`). */
const starting = (slot: string, userId: string, order: number): AccountSummary => ({
  account: userId,
  slot,
  userId,
  phase: 'restoring',
  order,
  sync: 'idle',
  unread: { notifications: 0, mentions: 0 },
});

/**
 * What to show until the backend answers, or nothing: no list was kept for
 * the account that opens, or something is under way with an account that only
 * the backend can tell of. Then the page starts as it does without one.
 */
export const readKeptStart = async (): Promise<KeptStart | undefined> => {
  if (typeof indexedDB === 'undefined' || !indexedDB.databases) return undefined;
  const names = (await indexedDB.databases()).flatMap(({ name }) => (name ? [name] : []));
  if (!names.includes(APP_DATABASE) || !names.some((name) => name.endsWith(FIRST_SCREEN))) {
    return undefined;
  }
  const values = await readFrom(APP_DATABASE, [APP_STORE], async (transaction) => {
    const store = transaction.objectStore(APP_STORE);
    const [registry, keys] = await Promise.all([
      asked(store.get(REGISTRY)),
      asked(store.getAllKeys(IDBKeyRange.bound(CLEARING, `${CLEARING}\uffff`))),
    ]);
    return { registry: registry as string | undefined, clearing: keys.length > 0 };
  });
  if (!values?.registry || values.clearing) return undefined;
  const registry = JSON.parse(values.registry) as Registry;
  if (registry.accounts.some((entry) => UNDER_WAY.some((mark) => Reflect.get(entry, mark)))) {
    return undefined;
  }
  // A sign-in form that was opened and left is no account.
  const entries = registry.accounts.flatMap((entry, order) =>
    entry.user_id ? [{ ...entry, userId: entry.user_id, order }] : []
  );
  const read = await Promise.all(
    entries.map(async ({ slot, userId, attempt, label, order }) => {
      const records = await Promise.all(recordsOf(names, slot).map(readRecord));
      const record = records.find(
        (one) =>
          one?.account.slot === slot &&
          one.account.userId === userId &&
          (!attempt || one.account.signIn === attempt)
      );
      const account = { ...(record?.account ?? starting(slot, userId, order)), order };
      if (label) account.label = label;
      return { account, record: record && { ...record, account } };
    })
  );
  const lastActive = registry.last_active ?? undefined;
  // As `pickActiveAccount` picks it: the first, unless the last one is there.
  const opens = read.find(({ account }) => account.account === lastActive) ?? read[0];
  if (!opens?.record || opens.record.rooms.length === 0) return undefined;
  return {
    accounts: read.map(({ account }) => account),
    lastActive,
    capabilities: opens.record.capabilities,
    kept: read.flatMap(({ record }) => (record ? [record] : [])),
  };
};

/**
 * Puts what was kept into the streams' stores, to show until each stream's own
 * snapshot takes its place. False, and nothing is put anywhere, if the backend
 * answered first.
 */
export const showKeptStart = (replica: Replica, start: KeptStart): boolean => {
  const { kept } = start;
  if (!replica.show('accounts', {}, undefined, undefined, start.accounts)) return false;
  kept.forEach(({ account: { account, signIn }, session, spaces, arranged, rooms }) => {
    replica.show('session', {}, account, signIn, session);
    replica.show('rooms', {}, account, signIn, rooms);
    replica.show('spaces', {}, account, signIn, spaces);
    Object.entries(arranged).forEach(([type, content]) =>
      replica.show('accountData', { type }, account, signIn, content)
    );
  });
  return true;
};
