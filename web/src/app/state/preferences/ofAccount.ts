import {
  KEYWORD_PREFIX,
  type AccountSettings,
  type OfferedSetting,
  type SettingChange,
  type SettingsPart,
} from '../../../backend/protocol.gen';
import { type Kept, readByName, readTexts } from './follow';
import { sameValue } from './same';
import { SETTING_NAMES, carefulOf, definitionOf, partOf } from './table';
import type { SettingName } from './values';

/*
 * The settings that are one account's own, as this page last knew them: what
 * its backend said, with what was changed here since. The backend decides
 * what is in force; this is what shows before it has said anything, and
 * while a change is on its way. Pure, as `follow.ts`.
 */

const PARTS = ['account', 'accountPrivate'] as const;
export type AccountPart = (typeof PARTS)[number];

/**
 * How a part that is this page's own came to be: `starting` until the
 * backend has compared it with the account's, `undecided` until the user has
 * chosen, `apart` once they chose to keep it.
 */
type OwnState = 'starting' | 'undecided' | 'apart';
type OwnParts = Partial<Record<AccountPart, OwnState>>;

/** By name; a keyword is an entry of its own (`keyword:<word>`). */
type ByKey = Record<string, Kept>;

export type AccountKept = {
  /** What the backend said last, without the defaults. */
  values: Record<string, unknown>;
  /** In the order they were added. */
  keywords: string[];
  /** Nobody can say what the user chose of the private ones that are missing. */
  careful: boolean;
  /** Changes the backend has not stored yet. */
  waiting: ByKey;
  /**
   * What shows of the parts in `own` instead of the account's: what this page
   * had before accounts kept settings, or was told to keep.
   */
  offer?: ByKey;
  /** The parts in which this page goes by `offer`. None without one. */
  own?: OwnParts;
};

export type AccountAsk =
  | { ask: 'offer'; account: string; part: AccountPart; values: OfferedSetting[]; later: boolean }
  | { ask: 'set'; account: string; changes: SettingChange[]; later: boolean };

const NAMES = SETTING_NAMES.filter(
  (name) => name !== 'keywords' && PARTS.some((part) => part === partOf(name))
);

const partOfKey = (key: string): SettingsPart | undefined =>
  key.startsWith(KEYWORD_PREFIX) ? 'accountPrivate' : partOf(key as SettingName);

export const wordKey = (word: string) => `${KEYWORD_PREFIX}${word}`;

/**
 * An account whose settings this page does not know yet: one that just
 * signed in, or with an `offer` one that was here before accounts kept any.
 * Until its backend has spoken nobody can say what the user chose, but where
 * this device has choices of its own.
 */
export const unknownAccount = (offer?: ByKey): AccountKept => ({
  values: {},
  keywords: [],
  careful: offer === undefined,
  waiting: {},
  ...(offer && { offer, own: { account: 'starting', accountPrivate: 'starting' } }),
});

const STATES: OwnState[] = ['starting', 'undecided', 'apart'];
/** One that cannot be read is compared again; without any all are. */
const readOwn = (raw: unknown): OwnParts => {
  const own = typeof raw === 'object' && raw !== null ? (raw as OwnParts) : undefined;
  const parts = PARTS.filter((part) => !own || own[part] !== undefined);
  return Object.fromEntries(
    parts.map((part) => [part, STATES.find((one) => one === own?.[part]) ?? 'starting'])
  );
};

/** As it was stored, value by value: what cannot be read is missing. */
export const readAccount = (raw: unknown): AccountKept => {
  if (typeof raw !== 'object' || raw === null) return unknownAccount();
  const { values, keywords, careful, waiting, offer, own } = raw as Partial<AccountKept>;
  return {
    values: typeof values === 'object' && values !== null ? { ...values } : {},
    keywords: readTexts(keywords),
    careful: (offer === undefined || own !== undefined) && careful !== false,
    waiting: readByName(waiting),
    ...(offer !== undefined && { offer: readByName(offer), own: readOwn(own) }),
  };
};

const ownState = (kept: AccountKept, part: SettingsPart | undefined): OwnState | undefined =>
  kept.own?.[part as AccountPart];
const isOwn = (kept: AccountKept, part: SettingsPart | undefined): boolean =>
  ownState(kept, part) !== undefined;

/** `kept` with none but these parts as its own; their entries are in `offer`. */
const withOwn = (kept: AccountKept, own: OwnParts): AccountKept => {
  const next = { ...kept };
  delete next.offer;
  delete next.own;
  if (Object.keys(own).length === 0) return next;
  const isIn = ([key]: [string, Kept]) => own[partOfKey(key) as AccountPart] !== undefined;
  return {
    ...next,
    offer: Object.fromEntries(Object.entries(kept.offer ?? {}).filter(isIn)),
    own,
  };
};

const entryOf = (kept: AccountKept, key: string): Kept | undefined =>
  kept.waiting[key] ?? kept.offer?.[key];

const wordsOf = (kept: AccountKept): string[] => {
  const offered = Object.keys(kept.offer ?? {})
    .filter((key) => key.startsWith(KEYWORD_PREFIX))
    .map((key) => key.slice(KEYWORD_PREFIX.length));
  const base = isOwn(kept, 'accountPrivate') ? offered : kept.keywords;
  const words = base.filter((word) => kept.waiting[wordKey(word)]?.v !== null);
  const added = Object.entries(kept.waiting)
    .filter(([key, { v }]) => key.startsWith(KEYWORD_PREFIX) && v !== null)
    .map(([key]) => key.slice(KEYWORD_PREFIX.length))
    .filter((word) => !words.includes(word));
  return [...words, ...added];
};

/** What shows for a name, and whether someone chose it. */
export const accountShown = (
  kept: AccountKept,
  name: SettingName
): { value: unknown; chosen: boolean; careful: boolean } => {
  if (name === 'keywords') {
    const value = wordsOf(kept);
    return { value, chosen: value.length > 0, careful: false };
  }
  const entry = entryOf(kept, name);
  const said = entry ? entry.v : kept.values[name] ?? null;
  const definition = definitionOf(name);
  const value = said === null ? undefined : definition.check(said);
  if (value !== undefined) return { value, chosen: true, careful: false };
  const side = carefulOf(name);
  // What a newer version chose cannot be read here. Changed here, to the
  // default too, it is known.
  const careful = side !== undefined && (said !== null || (kept.careful && !entry));
  return { value: careful ? side : definition.fallback(), chosen: false, careful };
};

/** The names of a part in which what shows and what the backend says differ. */
export const accountDiffers = (
  kept: AccountKept,
  settings: AccountSettings,
  part: AccountPart
): SettingName[] => {
  const names = NAMES.filter((name) => {
    if (partOf(name) !== part) return false;
    const definition = definitionOf(name);
    const theirs = settings[part].values[name] ?? null;
    // What a newer version chose is on its careful side here. Without one it
    // shows as it did, and is no difference.
    const shown =
      theirs === null
        ? definition.fallback()
        : definition.check(theirs as never) ?? carefulOf(name);
    return shown !== undefined && !sameValue(shown, accountShown(kept, name).value);
  });
  const words = wordsOf(kept);
  const others =
    part === 'accountPrivate' &&
    (words.length !== settings.keywords.length ||
      words.some((word) => !settings.keywords.includes(word)));
  return others ? [...names, 'keywords'] : names;
};

/** Goes by what the account's backend says, but for what is this page's own. */
export const accountSays = (kept: AccountKept, settings: AccountSettings): AccountKept => {
  // It has lost what it knew, and nothing of the account is here yet: what
  // this page knew goes on until then.
  const lost = (part: AccountPart) =>
    settings[part].kept === 'unknown' && settings[part].state === 'together';
  const valuesOf = (part: AccountPart) => {
    if (isOwn(kept, part)) return {};
    return lost(part)
      ? Object.fromEntries(
          Object.entries(kept.values).filter(([name]) => partOf(name as SettingName) === part)
        )
      : settings[part].values;
  };
  const wordsKept = lost('accountPrivate') ? kept.keywords : settings.keywords;
  const next: AccountKept = {
    ...kept,
    values: { ...valuesOf('account'), ...valuesOf('accountPrivate') },
    keywords: isOwn(kept, 'accountPrivate') ? [] : wordsKept,
    careful: settings.accountPrivate.careful && !isOwn(kept, 'accountPrivate'),
  };
  return sameValue(next, kept) ? kept : next;
};

/** The account's backend spoke. */
export const accountHeard = (kept: AccountKept, settings: AccountSettings): AccountKept => {
  // Where it is the same everywhere by now there is nothing to ask.
  const same = PARTS.find(
    (part) =>
      ownState(kept, part) === 'undecided' &&
      settings[part].settled &&
      accountDiffers(kept, settings, part).length === 0
  );
  if (!same) return accountSays(kept, settings);
  const own = { ...kept.own };
  delete own[same];
  return accountHeard(withOwn(kept, own), settings);
};

/** The user changed something, to a value as it is kept (`keptValue`). */
export const accountChanged = (
  kept: AccountKept,
  name: SettingName,
  value: unknown,
  at: number
): AccountKept => {
  if (['undecided', 'apart'].includes(ownState(kept, partOf(name)) ?? '')) {
    // It stays here.
    if (name !== 'keywords') return { ...kept, offer: { ...kept.offer, [name]: { v: value } } };
    const words = Array.isArray(value) ? (value as string[]) : [];
    const others = Object.entries(kept.offer ?? {}).filter(
      ([key]) => !key.startsWith(KEYWORD_PREFIX)
    );
    const entries = words.map((word): [string, Kept] => [wordKey(word), { v: true }]);
    return { ...kept, offer: Object.fromEntries([...others, ...entries]) };
  }
  if (name !== 'keywords')
    return { ...kept, waiting: { ...kept.waiting, [name]: { v: value, at } } };
  const next = Array.isArray(value) ? (value as string[]) : [];
  const now = wordsOf(kept);
  const waiting = { ...kept.waiting };
  now
    .filter((word) => !next.includes(word))
    .forEach((word) => {
      waiting[wordKey(word)] = { v: null, at };
    });
  next
    .filter((word) => !now.includes(word))
    .forEach((word, index) => {
      // Added together, they keep their order.
      waiting[wordKey(word)] = { v: true, at: at + index };
    });
  return { ...kept, waiting };
};

const offerOf = (offer: ByKey, part: AccountPart): OfferedSetting[] => {
  const names: OfferedSetting[] = NAMES.filter((name) => partOf(name) === part).map((name) => {
    const entry = offer[name];
    const chosen = entry !== undefined && entry.v !== null;
    const value = chosen ? entry.v : definitionOf(name).fallback();
    return { key: name, value: value as OfferedSetting['value'], chosen };
  });
  const words: OfferedSetting[] = Object.keys(offer)
    .filter((key) => key.startsWith(KEYWORD_PREFIX) && part === 'accountPrivate')
    .map((key) => ({ key, value: true, chosen: true }));
  return [...names, ...words];
};

/**
 * What is still to be asked of the account's backend, in this order. `later`
 * for all accounts but one: the same written to two homeservers in the same
 * second shows that both accounts are one person's.
 */
export const accountAsks = (
  account: string,
  kept: AccountKept,
  later: boolean,
  now: number
): AccountAsk[] => {
  const offers: AccountAsk[] = PARTS.filter((part) => ownState(kept, part) === 'starting').map(
    (part) => ({ ask: 'offer', account, part, values: offerOf(kept.offer ?? {}, part), later })
  );
  // What was changed before the answer is a change of what the answer is.
  const waiting = Object.entries(kept.waiting).filter(([key]) => !isOwn(kept, partOfKey(key)));
  if (waiting.length === 0) return offers;
  // One request at a time: what may be written later is asked last.
  const soon = waiting.filter(([, entry]) => !entry.later);
  const changes = (soon.length > 0 ? soon : waiting).map(([key, { v, at }]) => ({
    key,
    value: v as SettingChange['value'],
    // One that is ahead by a millisecond for its order is not of the future.
    age: Math.max(0, now - (at ?? now)),
  }));
  return [...offers, { ask: 'set', account, changes, later: soon.length === 0 }];
};

/**
 * The backend answered what this page offered of `parts`: what it has it says
 * from now on. `left` names those it could not compare yet, or that differ.
 */
export const accountOffered = (
  kept: AccountKept,
  left: Partial<Record<AccountPart, 'starting' | 'undecided'>> = {},
  parts: readonly AccountPart[] = PARTS
): AccountKept => {
  // The user may have chosen since.
  const asked = parts.filter((part) => ownState(kept, part) === 'starting');
  if (asked.length === 0) return kept;
  const became = (key: string) => {
    const part = asked.find((one) => one === partOfKey(key));
    return part && (left[part] ?? 'gone');
  };
  const own: OwnParts = { ...kept.own };
  asked.forEach((part) => {
    if (left[part]) own[part] = left[part];
    else delete own[part];
  });
  const values = { ...kept.values };
  const offer = { ...kept.offer };
  Object.entries(offer).forEach(([key, { v }]) => {
    // Shown until the backend says it itself.
    const isValue = !key.startsWith(KEYWORD_PREFIX) && v !== null;
    if (became(key) === 'gone' && isValue) values[key] = v;
  });
  // What was changed since stays here with the rest.
  const waiting = { ...kept.waiting };
  Object.entries(kept.waiting).forEach(([key, entry]) => {
    if (became(key) !== 'undecided') return;
    delete waiting[key];
    if (key.startsWith(KEYWORD_PREFIX) && entry.v === null) delete offer[key];
    else offer[key] = entry;
  });
  const keywords =
    became(KEYWORD_PREFIX) === 'gone' ? wordsOf({ ...kept, waiting: {} }) : kept.keywords;
  return withOwn({ ...kept, values, keywords, offer, waiting }, own);
};

/**
 * The user goes by the account's settings from now on. The keywords that were
 * added here go there. A part that was not compared yet is, once it can be:
 * the user was not asked about it; nor is one of an account whose backend has
 * not spoken (`settings`). Where the account has nothing it gets this page's.
 * `later` as in an offer, for the keywords.
 */
export const accountJoined = (
  kept: AccountKept,
  settings: AccountSettings | undefined,
  now: number,
  later = false
): AccountKept => {
  if (!kept.own) return kept;
  const own: OwnParts = {};
  PARTS.forEach((part) => {
    const isOpen = ownState(kept, part) === 'starting' || settings?.[part].kept !== 'something';
    if (isOwn(kept, part) && isOpen) own[part] = 'starting';
  });
  if (!settings) return withOwn(kept, own);
  const waiting = { ...kept.waiting };
  if (isOwn(kept, 'accountPrivate') && !own.accountPrivate) {
    wordsOf(kept)
      .filter((word) => !settings.keywords.includes(word))
      .forEach((word, index) => {
        waiting[wordKey(word)] = { v: true, at: now + index, ...(later && { later }) };
      });
  }
  return accountSays(withOwn({ ...kept, waiting }, own), settings);
};

/** The user keeps what this page shows of the account's settings to itself. */
export const accountApart = (kept: AccountKept): AccountKept => {
  const offer: ByKey = {};
  NAMES.forEach((name) => {
    const { value, chosen, careful } = accountShown(kept, name);
    // A value nobody can say is on its careful side, and stays there.
    if (chosen || careful) offer[name] = { v: value };
  });
  wordsOf(kept).forEach((word) => {
    offer[wordKey(word)] = { v: true };
  });
  return {
    values: {},
    keywords: [],
    careful: false,
    waiting: {},
    offer,
    own: { account: 'apart', accountPrivate: 'apart' },
  };
};

/** The backend stored changes: those that were not changed again since. */
export const accountStored = (
  kept: AccountKept,
  changes: readonly SettingChange[]
): AccountKept => {
  const done = changes.filter(
    ({ key, value }) => key in kept.waiting && sameValue(kept.waiting[key].v, value)
  );
  if (done.length === 0) return kept;
  const waiting = { ...kept.waiting };
  const values = { ...kept.values };
  let { keywords } = kept;
  done.forEach(({ key, value }) => {
    delete waiting[key];
    // Shown until the backend says it itself.
    if (key.startsWith(KEYWORD_PREFIX)) {
      const word = key.slice(KEYWORD_PREFIX.length);
      keywords = keywords.filter((one) => one !== word);
      if (value !== null) keywords = [...keywords, word];
    } else if (value === null) delete values[key];
    else values[key] = value;
  });
  return { ...kept, waiting, values, keywords };
};
