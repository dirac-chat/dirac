import type {
  AccountSettings,
  OfferedSetting,
  SettingChange,
  SettingsChoice,
  SettingsOffered,
  SettingsPart,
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
  /** The account does not have it: it shows on this device alone. */
  mine?: true;
};
export type Entries = { [K in SettingName]?: Kept };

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
  waiting: SettingName[];
  /** Accounts whose different settings the user was told of. */
  seen: string[];
};

/** What a backend is to be asked. Each may be asked again. */
export type Ask =
  | { ask: 'offer'; account: string; part: HalfName; values: OfferedSetting[]; later: boolean }
  | { ask: 'set'; account: string; names: SettingName[]; changes: SettingChange[] }
  | { ask: 'choose'; account: string; part: SettingsPart; choice: SettingsChoice };

/** What is known of each signed-in account's settings. */
export type Known = ReadonlyMap<string, AccountSettings>;

const NAMES: Record<HalfName, SettingName[]> = {
  you: SETTING_NAMES.filter((name) => partOf(name) === 'you'),
  youPrivate: SETTING_NAMES.filter((name) => partOf(name) === 'youPrivate'),
};
export const halfOf = (name: SettingName): HalfName | undefined =>
  HALVES.find((half) => NAMES[half].includes(name));

const fallbackOf = (name: SettingName): unknown => definitionOf(name).fallback();

/** What this device shows for a name. A value this version does not know shows as the default. */
export const shownOf = (own: Entries, name: SettingName): unknown => {
  const entry = own[name];
  if (entry === undefined || entry.v === null) return fallbackOf(name);
  return definitionOf(name).check(entry.v as never) ?? fallbackOf(name);
};

/** `own` without `drop`, and with `put`. */
const withEntries = (own: Entries, drop: readonly SettingName[], put: Entries): Entries => {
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
    own: Object.fromEntries(Object.entries(own).filter(([name]) => isSettingName(name))),
    waiting: readTexts(raw.waiting).filter(
      (name) => isSettingName(name) && name in own
    ) as SettingName[],
    seen: readTexts(raw.seen),
  };
};

const withHalf = (you: You, name: HalfName, half: Half): You =>
  sameValue(you.halves[name], half) ? you : { ...you, halves: { ...you.halves, [name]: half } };

const eachHalf = (you: You, change: (half: Half, name: HalfName) => Half): You =>
  HALVES.reduce((soFar, name) => withHalf(soFar, name, change(soFar.halves[name], name)), you);

/** The names of a half in which this device and the account's `values` differ. */
const differences = (
  you: You,
  half: HalfName,
  values: AccountSettings['you']['values']
): SettingName[] =>
  NAMES[half].filter((name) => {
    const theirs = values[name] ?? null;
    const shown = theirs === null ? fallbackOf(name) : definitionOf(name).check(theirs as never);
    // What a newer version chose shows here as it did, and is no difference.
    return shown !== undefined && !sameValue(shown, shownOf(you.own, name));
  });

const untouched = (you: You, half: HalfName): boolean =>
  NAMES[half].every((name) => (you.own[name]?.v ?? null) === null);

/**
 * The state of a device that never had one, with the values it had: `own`
 * holds those that differ from the defaults.
 */
export const begin = (own: Entries, accounts: readonly string[]): You => {
  const you: You = {
    follows: accounts[0],
    halves: { you: { state: 'alone' }, youPrivate: { state: 'alone' } },
    own,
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
    // Nobody's now: a look without times, and nothing private.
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
  const next: You = { ...you, follows: accounts[0], waiting: [] };
  return eachHalf(next, (half) => {
    if (half.state === 'alone') return { state: 'starting', how: 'take' };
    // A device kept apart stays so.
    if (half.state === 'apart') return half;
    return { state: 'starting', how: 'hand' };
  });
};

/** The user keeps the settings in another of the accounts. */
export const follow = (you: You, account: string): You =>
  eachHalf({ ...you, follows: account, waiting: [] }, () => ({ state: 'starting', how: 'join' }));

/** Goes by the account's values, but for what was changed here since. */
const taken = (you: You, half: HalfName, values: AccountSettings['you']['values']): You => {
  const free = NAMES[half].filter((name) => !you.waiting.includes(name));
  const put: Entries = {};
  const drop: SettingName[] = [];
  free.forEach((name) => {
    const theirs = values[name] ?? null;
    const own = you.own[name];
    if (theirs !== null) {
      // One of a newer version: what showed until now stays.
      if (definitionOf(name).check(theirs as never) === undefined) return;
      if (!own || own.mine || !sameValue(own.v, theirs)) put[name] = { v: theirs };
    } else if (own && !own.mine) drop.push(name);
  });
  if (drop.length === 0 && Object.keys(put).length === 0) return you;
  return { ...you, own: withEntries(you.own, drop, put) };
};

const heardHalf = (you: You, name: HalfName, settings: AccountSettings): You => {
  const half = you.halves[name];
  const said = settings[name];
  if (said.kept === 'unknown' || half.state === 'alone' || half.state === 'apart') return you;
  const something = said.kept === 'something';

  if (half.state === 'undecided' || (half.state === 'together' && said.state === 'undecided')) {
    const differs = differences(you, name, said.values);
    const settled = differs.length === 0;
    return withHalf(
      you,
      name,
      settled ? { state: 'starting', how: 'join' } : { state: 'undecided', differs }
    );
  }
  if (half.state === 'starting') {
    // The user decided, and the backend is told first (`asks`).
    if (said.state === 'undecided') return you;
    if (half.how === 'take' || half.how === 'join') {
      if (something) {
        // The look of a device nobody was signed in on goes with it.
        const own = { ...you.own };
        NAMES[name].forEach((one) => {
          if (!you.waiting.includes(one)) delete own[one];
        });
        return taken(withHalf({ ...you, own }, name, { state: 'together' }), name, said.values);
      }
      const gives = half.how === 'join' && !untouched(you, name);
      return withHalf(
        you,
        name,
        gives ? { state: 'starting', how: 'give' } : { state: 'together' }
      );
    }
    if (half.how === 'hand' && !something) {
      const hands = !untouched(you, name);
      return withHalf(you, name, { state: 'together', ...(hands && { how: 'hand' }) });
    }
    // Compared by the backend (`asks`).
    return you;
  }
  // Another device gave the account its settings before this one's next change.
  if (half.how !== undefined && something)
    return withHalf(you, name, { state: 'starting', how: 'give' });
  return half.how === undefined ? taken(you, name, said.values) : you;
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

/** The user changed something, to a value as it is kept (`keptValue`). */
export const changed = (you: You, name: SettingName, value: unknown, at: number): You => {
  const half = halfOf(name);
  if (half === undefined) return you;
  const next: You = { ...you, own: { ...you.own, [name]: { v: value, at } } };
  const { state, how } = you.halves[half];
  const goesUp =
    state === 'together' || (state === 'starting' && (how === 'take' || how === 'join'));
  if (!goesUp || you.waiting.includes(name)) return next;
  return { ...next, waiting: [...you.waiting, name] };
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
const offerOf = (you: You, half: HalfName, now: number): OfferedSetting[] =>
  NAMES[half].map((name) => {
    const entry = you.own[name];
    const value = shownOf(you.own, name);
    const chosen = entry !== undefined && entry.v !== null;
    // An open event says when only of a change made for this account: the
    // same times on two homeservers would show whose both accounts are.
    const dated = entry?.at !== undefined && (half === 'youPrivate' || you.waiting.includes(name));
    return {
      key: name,
      value: chosen ? (entry.v as OfferedSetting['value']) : (value as OfferedSetting['value']),
      chosen,
      ...(dated ? { age: Math.max(0, now - (entry.at as number)) } : {}),
    };
  });

/** What is still to be asked, in this order. */
export const asks = (you: You, known: Known, now: number): Ask[] => {
  const account = you.follows;
  const settings = account === undefined ? undefined : known.get(account);
  if (account === undefined || settings === undefined) return [];
  const list: Ask[] = [];
  HALVES.forEach((part) => {
    const half = you.halves[part];
    const said = settings[part];
    const waits = you.waiting.some((name) => halfOf(name) === part);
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
  const ready = you.waiting.filter((name) => {
    const half = you.halves[halfOf(name) as HalfName];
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
    const differs = NAMES[part].filter((name) => answer.differs.includes(name));
    const waiting = you.waiting.filter((name) => halfOf(name) !== part);
    return { ...withHalf(you, part, { state: 'undecided', differs }), waiting };
  }
  // The account has them now, or the same.
  const own = { ...you.own };
  const has = NAMES[part].filter((name) => (own[name]?.v ?? null) !== null);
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
    .filter(({ key, value }) => sameValue(you.own[key as SettingName]?.v ?? null, value))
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
            settings[half].kept === 'something' &&
            differences(you, half, settings[half].values).length > 0
        )
    )
    .map(([account]) => ({ account, seen: you.seen.includes(account) }));

/** The names in which this device and the account followed differ, whatever its state. */
export const differsFrom = (you: You, half: HalfName, settings: AccountSettings): SettingName[] =>
  settings[half].kept === 'something' ? differences(you, half, settings[half].values) : [];
