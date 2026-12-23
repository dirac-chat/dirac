import {
  EXPLORE_SERVER_PREFIX,
  type AccountSettings,
  type OfferedSetting,
  type SettingChange,
  type SettingsChoice,
  type SettingsOffered,
  type SettingsPart,
} from '../../../backend/protocol.gen';
import { sameValue } from './same';
import { SETTING_NAMES, definitionOf, isSettingName, partOf } from './table';
import type { SettingName } from './values';

/*
 * The user's own settings on this device: the account they are kept in, and
 * what holds while that is not known, or is something else than here. Pure:
 * what happened goes in, and the state with what is still to be asked of a
 * backend comes out, the same for every tab.
 */

/** The two parts of the user's settings, each judged by itself. */
export const HALVES = ['you', 'youPrivate'] as const;
export type HalfName = (typeof HALVES)[number];

/** A value of this device's: null for the default. */
export type Kept = {
  v: unknown;
  /** When it was changed here; not known for one from before settings had times. */
  at?: number;
  /**
   * The account does not have it: it shows on this device alone, and an
   * account gets it only when the user says that it is to have these.
   */
  mine?: true;
};
/**
 * By name. A list is an entry for each of its items, which keep the order
 * they were added in: `exploreServer:<server>`, true or removed.
 */
export type Entries = Partial<Record<string, Kept>>;

/**
 * What becomes of this device's values once it is known what the account has.
 * - `take`: the account's go before; where it has none, these stay to look at.
 * - `join`: the same, but an account without gets these.
 * - `give`: they are compared, and an account without gets these.
 * - `hand`: the same, but it gets them with the next change only.
 */
export type How = 'take' | 'join' | 'give' | 'hand';

export type Half = {
  state: 'alone' | 'starting' | 'together' | 'undecided' | 'apart';
  /** While `starting`; with `together`, what the next change does first. */
  how?: How;
  /** While `undecided`. */
  differs?: SettingName[];
};

export type You = {
  /** The account the settings are kept in. */
  follows?: string;
  halves: Record<HalfName, Half>;
  /** What this device shows; a name that is missing has its default. */
  own: Entries;
  /** Names whose change the backend has not stored yet. */
  waiting: string[];
  /** Accounts whose different settings the user was told of. */
  seen: string[];
};

/** What a backend is to be asked. Each may be asked again. */
export type Ask =
  | { ask: 'offer'; account: string; part: HalfName; values: OfferedSetting[]; later: boolean }
  | { ask: 'set'; account: string; names: string[]; changes: SettingChange[] }
  | { ask: 'choose'; account: string; part: SettingsPart; choice: SettingsChoice };

/** What is known of each signed-in account's settings. */
export type Known = ReadonlyMap<string, AccountSettings>;

const LIST = 'exploreServers';
const LIST_HALF: HalfName = 'youPrivate';
const ZONE = 'timeZone';
const isItem = (key: string): boolean => key.startsWith(EXPLORE_SERVER_PREFIX);
const itemKey = (item: string): string => `${EXPLORE_SERVER_PREFIX}${item}`;
/** The items of the list, in their order. */
const itemsOf = (own: Entries): string[] =>
  Object.keys(own)
    .filter((key) => isItem(key) && own[key]?.v === true)
    .map((key) => key.slice(EXPLORE_SERVER_PREFIX.length));
/** The setting an entry belongs to. */
export const nameOf = (key: string): SettingName | undefined => {
  if (isItem(key)) return LIST;
  return isSettingName(key) ? key : undefined;
};
const namesOf = (keys: readonly string[]): SettingName[] =>
  Array.from(new Set(keys.flatMap((key) => nameOf(key) ?? [])));

/** Those of a half that are one entry each. */
const NAMES: Record<HalfName, SettingName[]> = {
  you: SETTING_NAMES.filter((name) => partOf(name) === 'you'),
  youPrivate: SETTING_NAMES.filter((name) => partOf(name) === 'youPrivate' && name !== LIST),
};
export const halfOf = (name: SettingName): HalfName | undefined =>
  HALVES.find((half) => partOf(name) === half);
const halfOfKey = (key: string): HalfName | undefined => {
  const name = nameOf(key);
  return name && halfOf(name);
};

/** What an account has of a half, with the items of the list in their order. */
const theirsOf = (settings: AccountSettings, half: HalfName): Record<string, unknown> => ({
  ...settings[half].values,
  ...(half === LIST_HALF &&
    Object.fromEntries(settings.exploreServers.map((item) => [itemKey(item), true]))),
});

/** The entries a half has or could have. */
const keysOf = (half: HalfName, ...has: object[]): string[] => {
  const items = half === LIST_HALF ? has.flatMap((one) => Object.keys(one)).filter(isItem) : [];
  return Array.from(new Set([...NAMES[half], ...items]));
};

const fallbackOf = (name: SettingName): unknown => definitionOf(name).fallback();

/** What this device shows for a name. A value this version does not know shows as the default. */
export const shownOf = (own: Entries, name: SettingName): unknown => {
  if (name === LIST) return itemsOf(own);
  const entry = own[name];
  if (entry === undefined || entry.v === null) return fallbackOf(name);
  return definitionOf(name).check(entry.v as never) ?? fallbackOf(name);
};

/** A value as it is kept: null for the default. */
export const keptOf = (own: Entries, name: SettingName): unknown => {
  if (name !== LIST) return own[name]?.v ?? null;
  const items = itemsOf(own);
  return items.length > 0 ? items : null;
};

/** `own` without `drop`, and with `put`. */
const withEntries = (own: Entries, drop: readonly string[], put: Entries): Entries => {
  const next = { ...own };
  drop.forEach((name) => delete next[name]);
  return { ...next, ...put };
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A value as it was stored, or undefined for what cannot be one. */
export const readKept = (raw: unknown): Kept | undefined => {
  if (!isRecord(raw) || raw.v === undefined) return undefined;
  const { v, at, mine } = raw;
  return { v, ...(typeof at === 'number' && { at }), ...(mine === true && { mine }) };
};

/** Values by name as they were stored, without those that cannot be read. */
export const readByName = (raw: unknown): Record<string, Kept> =>
  Object.fromEntries(
    Object.entries(isRecord(raw) ? raw : {}).flatMap(([name, value]) => {
      const kept = readKept(value);
      return kept ? [[name, kept]] : [];
    })
  );

export const readTexts = (raw: unknown): string[] =>
  Array.isArray(raw) ? raw.filter((one) => typeof one === 'string') : [];

const STATES: Half['state'][] = ['alone', 'starting', 'together', 'undecided', 'apart'];
const WAYS: How[] = ['take', 'join', 'give', 'hand'];

const readHalf = (raw: unknown): Half | undefined => {
  if (!isRecord(raw)) return undefined;
  const state = STATES.find((one) => one === raw.state);
  const how = WAYS.find((one) => one === raw.how);
  if (state === undefined || (state === 'starting' && how === undefined)) return undefined;
  const differs = readTexts(raw.differs).filter(isSettingName);
  return { state, ...(how && { how }), ...(state === 'undecided' && { differs }) };
};

/**
 * The state as it was stored, value by value: one that cannot be read is
 * missing. Undefined where it is not known what the device goes by: that
 * starts over.
 */
export const readYou = (raw: unknown): You | undefined => {
  if (!isRecord(raw) || !isRecord(raw.halves) || !isRecord(raw.own)) return undefined;
  const { halves, follows } = raw;
  const [you, youPrivate] = HALVES.map((name) => readHalf(halves[name]));
  const followed = typeof follows === 'string';
  const alone = you?.state === 'alone' && youPrivate?.state === 'alone';
  if (!you || !youPrivate || followed === alone) return undefined;
  const own = readByName(raw.own);
  return {
    ...(followed && { follows }),
    halves: { you, youPrivate },
    own: Object.fromEntries(Object.entries(own).filter(([key]) => key !== LIST && nameOf(key))),
    waiting: readTexts(raw.waiting).filter((key) => key in own && key !== LIST && nameOf(key)),
    seen: readTexts(raw.seen),
  };
};

const withHalf = (you: You, name: HalfName, half: Half): You =>
  sameValue(you.halves[name], half) ? you : { ...you, halves: { ...you.halves, [name]: half } };

const eachHalf = (you: You, change: (half: Half, name: HalfName) => Half): You =>
  HALVES.reduce((soFar, name) => withHalf(soFar, name, change(soFar.halves[name], name)), you);

/** The names of a half in which this device and the account differ. */
const differences = (you: You, half: HalfName, settings: AccountSettings): SettingName[] => {
  const values = theirsOf(settings, half);
  const differs = keysOf(half, you.own, values).filter((key) => {
    const theirs = values[key] ?? null;
    const name = nameOf(key) as SettingName;
    if (name === LIST) return !sameValue(theirs, you.own[key]?.v ?? null);
    const shown = theirs === null ? fallbackOf(name) : definitionOf(name).check(theirs as never);
    // What a newer version chose shows here as it did, and is no difference.
    return shown !== undefined && !sameValue(shown, shownOf(you.own, name));
  });
  return namesOf(differs);
};

const untouched = (you: You, half: HalfName): boolean =>
  keysOf(half, you.own).every((key) => (you.own[key]?.v ?? null) === null);

/** What of a half could go to an account: chosen, and not for this device alone. */
const givable = (own: Entries, half: HalfName): string[] =>
  keysOf(half, own).filter((key) => (own[key]?.v ?? null) !== null && !own[key]?.mine);

/**
 * The user said that an account without settings gets these: that holds for
 * all of the half that shows, also what is on this device alone.
 */
const forAccount = (you: You, half: HalfName): You => ({
  ...you,
  own: Object.fromEntries(
    Object.entries(you.own).map(([key, entry]) => {
      const { mine, ...kept } = entry as Kept;
      return [key, mine && halfOfKey(key) === half ? kept : (entry as Kept)];
    })
  ),
});

/** Whether the time zone is one that stayed with this device (`leftHere`). */
const zoneIsHere = (you: You): boolean => you.own[ZONE]?.mine === true;

/** Whether it goes on showing: the account has none, so there is no question. */
const zoneStays = (you: You, settings: AccountSettings): boolean =>
  zoneIsHere(you) && (settings.youPrivate.values[ZONE] ?? null) === null;

/** The names the user can be asked about. */
const questions = (you: You, half: HalfName, settings: AccountSettings): SettingName[] =>
  differences(you, half, settings).filter((name) => name !== ZONE || !zoneStays(you, settings));

/**
 * What goes on after the account it was kept in signed out. The servers the
 * user added are not handed to the next account, and the time zone stays with
 * this device: they would show one homeserver what belongs to another.
 */
const leftHere = (own: Entries): Entries => {
  const zone = own.timeZone;
  return withEntries(
    own,
    Object.keys(own).filter(isItem),
    zone && zone.v !== null ? { timeZone: { v: zone.v, mine: true } } : {}
  );
};

/** `own` with the list of the user, as it is kept elsewhere, as entries. */
const withItems = (own: Entries): Entries => {
  const { [LIST]: list, ...others } = own;
  const items = Array.isArray(list?.v) ? (list.v as string[]) : [];
  return { ...others, ...Object.fromEntries(items.map((item) => [itemKey(item), { v: true }])) };
};

/**
 * The state of a device that never had one, with the values it had: `own`
 * holds those that differ from the defaults.
 */
export const begin = (own: Entries, accounts: readonly string[]): You => {
  const you: You = {
    follows: accounts[0],
    halves: { you: { state: 'alone' }, youPrivate: { state: 'alone' } },
    own: withItems(own),
    waiting: [],
    seen: [],
  };
  if (accounts.length === 0) return you;
  return eachHalf(you, (_, half) => ({
    state: 'starting',
    how: untouched(you, half) ? 'take' : 'give',
  }));
};

/** The accounts signed in on this device, in their order. */
export const accountsAre = (you: You, accounts: readonly string[]): You => {
  if (you.follows !== undefined && accounts.includes(you.follows)) return you;
  if (accounts.length === 0) {
    if (you.follows === undefined) return you;
    // Nobody's now: a look without times, nothing private, and not where
    // the user looked for rooms.
    const own: Entries = {};
    NAMES.you.forEach((name) => {
      const entry = you.own[name];
      if (entry && entry.v !== null) own[name] = { v: entry.v, mine: true };
    });
    return {
      halves: { you: { state: 'alone' }, youPrivate: { state: 'alone' } },
      own,
      waiting: [],
      seen: [],
    };
  }
  const next = eachHalf({ ...you, follows: accounts[0], waiting: [] }, (half) => {
    if (half.state === 'alone') return { state: 'starting', how: 'take' };
    // A device kept apart stays so.
    if (half.state === 'apart') return half;
    return { state: 'starting', how: 'hand' };
  });
  return next.halves.youPrivate.how === 'hand' ? { ...next, own: leftHere(next.own) } : next;
};

/** The user keeps the settings in another of the accounts. */
export const follow = (you: You, account: string): You =>
  eachHalf({ ...you, follows: account, waiting: [] }, () => ({ state: 'starting', how: 'join' }));

/** `own` with the items of the list as the account has them first. */
const inOrder = (own: Entries, first: readonly string[]): Entries => {
  const keys = Object.keys(own);
  const items = Array.from(new Set([...first.filter((key) => key in own), ...keys.filter(isItem)]));
  const order = [...keys.filter((key) => !isItem(key)), ...items];
  return Object.fromEntries(order.map((key) => [key, own[key]]));
};

/** Goes by the account's values, but for what was changed here since. */
const taken = (you: You, half: HalfName, settings: AccountSettings): You => {
  const values = theirsOf(settings, half);
  const free = keysOf(half, you.own, values).filter((key) => !you.waiting.includes(key));
  const put: Entries = {};
  const drop: string[] = [];
  free.forEach((key) => {
    const theirs = values[key] ?? null;
    const own = you.own[key];
    if (theirs !== null) {
      // One of a newer version: what showed until now stays.
      const known = isItem(key) || definitionOf(key as SettingName).check(theirs as never);
      if (known === undefined) return;
      if (!own || own.mine || !sameValue(own.v, theirs)) put[key] = { v: theirs };
    } else if (own && !own.mine) drop.push(key);
  });
  const own = inOrder(withEntries(you.own, drop, put), Object.keys(values).filter(isItem));
  const changed =
    drop.length > 0 || Object.keys(put).length > 0 || !sameValue(itemsOf(own), itemsOf(you.own));
  return changed ? { ...you, own } : you;
};

const heardHalf = (you: You, name: HalfName, settings: AccountSettings): You => {
  const half = you.halves[name];
  const said = settings[name];
  if (said.kept === 'unknown' || half.state === 'alone' || half.state === 'apart') return you;
  // The backend found another device's settings, and does not know yet
  // whether the user is to be asked: what shows here stays until then.
  if (said.state === 'starting') return you;
  const something = said.kept === 'something';

  if (half.state === 'undecided' || (half.state === 'together' && said.state === 'undecided')) {
    const differs = questions(you, name, settings);
    if (differs.length > 0) return withHalf(you, name, { state: 'undecided', differs });
    // Nothing to ask any more: this word may be the last for a long time, so
    // it is gone by at once, unless the backend is to be told first. Nobody
    // said that the account is to get anything.
    return heardHalf(withHalf(you, name, { state: 'starting', how: 'take' }), name, settings);
  }
  if (half.state === 'starting') {
    // The user decided, and the backend is told first (`asks`).
    if (said.state === 'undecided') return you;
    if (half.how === 'take' || half.how === 'join') {
      if (something) {
        // The look of a device nobody was signed in on goes with it.
        const own = { ...you.own };
        keysOf(name, own).forEach((one) => {
          const stays = one === ZONE && zoneStays(you, settings);
          if (!stays && !you.waiting.includes(one)) delete own[one];
        });
        return taken(withHalf({ ...you, own }, name, { state: 'together' }), name, settings);
      }
      const gives = half.how === 'join' && !untouched(you, name);
      return gives
        ? withHalf(forAccount(you, name), name, { state: 'starting', how: 'give' })
        : withHalf(you, name, { state: 'together' });
    }
    if (half.how === 'hand' && !something) {
      const hands = givable(you.own, name).length > 0;
      return withHalf(you, name, { state: 'together', ...(hands && { how: 'hand' }) });
    }
    const differs = something && zoneIsHere(you) ? questions(you, name, settings) : [];
    if (differs.includes(ZONE)) {
      // It is not offered, so the backend cannot ask about it.
      const waiting = you.waiting.filter((key) => halfOfKey(key) !== name);
      return { ...withHalf(you, name, { state: 'undecided', differs }), waiting };
    }
    // Compared by the backend (`asks`).
    return you;
  }
  // Another device gave the account its settings before this one's next change.
  if (half.how !== undefined && something)
    return withHalf(you, name, { state: 'starting', how: 'give' });
  return half.how === undefined ? taken(you, name, settings) : you;
};

/** An account's backend said what it knows of its settings. */
export const heard = (you: You, account: string, known: Known): You => {
  const settings = known.get(account);
  if (settings === undefined) return you;
  if (account === you.follows) {
    return HALVES.reduce((soFar, name) => heardHalf(soFar, name, settings), you);
  }
  // Nothing was ever chosen here nor in the account followed, and this one
  // has settings: it is the one they are kept in.
  const followed = you.follows === undefined ? undefined : known.get(you.follows);
  const nothing =
    followed !== undefined &&
    HALVES.every((half) => followed[half].kept === 'nothing' && untouched(you, half)) &&
    you.waiting.length === 0 &&
    HALVES.every((half) => you.halves[half].state === 'together');
  if (!nothing || settings.you.kept !== 'something') return you;
  return heard(follow(you, account), account, known);
};

/** What makes the list that shows `value`. */
const itemsPut = (own: Entries, value: unknown, at: number): Entries => {
  const now = itemsOf(own);
  const next = Array.isArray(value) ? (value as string[]) : [];
  const put: Entries = {};
  now
    .filter((item) => !next.includes(item))
    .forEach((item) => {
      put[itemKey(item)] = { v: null, at };
    });
  next
    .filter((item) => !now.includes(item))
    .forEach((item, index) => {
      // Added together, they keep their order.
      put[itemKey(item)] = { v: true, at: at + index };
    });
  return put;
};

/** The user changed something, to a value as it is kept (`keptValue`). */
export const changed = (you: You, name: SettingName, value: unknown, at: number): You => {
  const half = halfOf(name);
  if (half === undefined) return you;
  const put = name === LIST ? itemsPut(you.own, value, at) : { [name]: { v: value, at } };
  if (Object.keys(put).length === 0) return you;
  // One that is added again goes to the end of its list.
  const next: You = { ...you, own: withEntries(you.own, Object.keys(put), put) };
  const { state, how } = you.halves[half];
  const goesUp =
    state === 'together' || (state === 'starting' && (how === 'take' || how === 'join'));
  if (!goesUp) return next;
  return { ...next, waiting: Array.from(new Set([...you.waiting, ...Object.keys(put)])) };
};

/** The user goes by the account's settings from now on, or gives it these. */
export const join = (you: You): You =>
  you.follows === undefined
    ? you
    : eachHalf(you, (half) =>
        half.state === 'undecided' || half.state === 'apart'
          ? { state: 'starting', how: 'join' }
          : half
      );

/** This device keeps its own from now on. */
export const keepApart = (you: You): You =>
  you.follows === undefined ? you : { ...eachHalf(you, () => ({ state: 'apart' })), waiting: [] };

export const sawOther = (you: You, account: string): You =>
  you.seen.includes(account) ? you : { ...you, seen: [...you.seen, account] };

/** Everything of a half, for the account to compare and, where it has none, to take. */
const offerOf = (you: You, half: HalfName, now: number): OfferedSetting[] => {
  const items = half === LIST_HALF ? itemsOf(you.own).map(itemKey) : [];
  const alone = (name: string) => you.own[name]?.mine === true;
  return [...NAMES[half], ...items]
    .filter((name) => !alone(name))
    .map((name) => {
      const entry = you.own[name];
      const value = isItem(name) || shownOf(you.own, name as SettingName);
      const chosen = entry !== undefined && entry.v !== null;
      // An open event says when only of a change made for this account: the
      // same times on two homeservers would show whose both accounts are.
      const dated =
        entry?.at !== undefined && (half === 'youPrivate' || you.waiting.includes(name));
      return {
        key: name,
        value: chosen ? (entry.v as OfferedSetting['value']) : (value as OfferedSetting['value']),
        chosen,
        ...(dated ? { age: Math.max(0, now - (entry.at as number)) } : {}),
      };
    });
};

/** What is still to be asked, in this order. */
export const asks = (you: You, known: Known, now: number): Ask[] => {
  const account = you.follows;
  const settings = account === undefined ? undefined : known.get(account);
  if (account === undefined || settings === undefined) return [];
  const list: Ask[] = [];
  HALVES.forEach((part) => {
    const half = you.halves[part];
    const said = settings[part];
    const waits = you.waiting.some((key) => halfOfKey(key) === part);
    // Settled here, and the backend still holds the question.
    if (said.state === 'undecided' && (half.state === 'apart' || half.state === 'starting')) {
      const choice = half.state === 'apart' ? 'apart' : 'together';
      list.push({ ask: 'choose', account, part, choice });
    }
    if (said.kept === 'unknown') return;
    const compares =
      half.state === 'starting' &&
      (half.how === 'give' || (half.how === 'hand' && said.kept === 'something'));
    const handsOver = half.state === 'together' && half.how === 'hand' && waits;
    if (compares || handsOver) {
      list.push({ ask: 'offer', account, part, values: offerOf(you, part, now), later: false });
    }
  });
  const ready = you.waiting.filter((key) => {
    const half = you.halves[halfOfKey(key) as HalfName];
    return half.state === 'together' && half.how === undefined;
  });
  if (ready.length > 0) {
    const changes = ready.map((name) => ({
      key: name as string,
      value: (you.own[name]?.v ?? null) as SettingChange['value'],
      age: Math.max(0, now - (you.own[name]?.at ?? now)),
    }));
    list.push({ ask: 'set', account, names: ready, changes });
  }
  return list;
};

/** The backend answered an offer. */
export const offered = (
  you: You,
  account: string,
  part: HalfName,
  answer: SettingsOffered
): You => {
  const half = you.halves[part];
  const open = half.state === 'starting' || (half.state === 'together' && half.how !== undefined);
  if (account !== you.follows || !open || answer.outcome === 'waits') return you;
  if (answer.outcome === 'differs') {
    const differs = namesOf(answer.differs).filter((name) => halfOf(name) === part);
    const waiting = you.waiting.filter((key) => halfOfKey(key) !== part);
    return { ...withHalf(you, part, { state: 'undecided', differs }), waiting };
  }
  // The account has them now, or the same.
  const own = { ...you.own };
  const has = givable(own, part);
  has.forEach((name) => {
    const { v, at } = own[name] as Kept;
    own[name] = { v, ...(at !== undefined && { at }) };
  });
  // Given ones count as on their way until the backend says them.
  const given = answer.outcome === 'given' ? has : [];
  const waiting = Array.from(new Set([...you.waiting, ...given]));
  return withHalf({ ...you, own, waiting }, part, { state: 'together' });
};

/** The backend stored changes: those that were not changed again since. */
export const stored = (you: You, account: string, changes: readonly SettingChange[]): You => {
  if (account !== you.follows) return you;
  const done = changes
    .filter(({ key, value }) => sameValue(you.own[key]?.v ?? null, value))
    .map(({ key }) => key);
  const waiting = you.waiting.filter((name) => !done.includes(name));
  return waiting.length === you.waiting.length ? you : { ...you, waiting };
};

/** The other accounts here whose settings differ from what this device shows. */
export const others = (you: You, known: Known): { account: string; seen: boolean }[] =>
  Array.from(known)
    .filter(
      ([account, settings]) =>
        account !== you.follows &&
        HALVES.some(
          (half) =>
            settings[half].kept === 'something' && differences(you, half, settings).length > 0
        )
    )
    .map(([account]) => ({ account, seen: you.seen.includes(account) }));

/** The names in which this device and the account followed differ, whatever its state. */
export const differsFrom = (you: You, half: HalfName, settings: AccountSettings): SettingName[] =>
  settings[half].kept === 'something' ? questions(you, half, settings) : [];
