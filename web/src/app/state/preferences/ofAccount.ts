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
  /** What this device had before accounts kept settings, for the backend to have. */
  offer?: ByKey;
};

export type AccountAsk =
  | { ask: 'offer'; account: string; part: AccountPart; values: OfferedSetting[]; later: boolean }
  | { ask: 'set'; account: string; changes: SettingChange[] };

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
  ...(offer && { offer }),
});

/** As it was stored, value by value: what cannot be read is missing. */
export const readAccount = (raw: unknown): AccountKept => {
  if (typeof raw !== 'object' || raw === null) return unknownAccount();
  const { values, keywords, careful, waiting, offer } = raw as Partial<AccountKept>;
  return {
    values: typeof values === 'object' && values !== null ? { ...values } : {},
    keywords: readTexts(keywords),
    careful: offer === undefined && careful !== false,
    waiting: readByName(waiting),
    ...(offer !== undefined && { offer: readByName(offer) }),
  };
};

/** What the account's backend says. */
export const accountHeard = (kept: AccountKept, settings: AccountSettings): AccountKept => {
  // Not yet: it says what is in force only once it has this device's own.
  if (kept.offer) return kept;
  // It has lost what it knew, and nothing of the account is here yet: what
  // this page knew goes on until then.
  const lost = (part: AccountPart) =>
    settings[part].kept === 'unknown' && settings[part].state === 'together';
  const valuesOf = (part: AccountPart) =>
    lost(part)
      ? Object.fromEntries(
          Object.entries(kept.values).filter(([name]) => partOf(name as SettingName) === part)
        )
      : settings[part].values;
  const next: AccountKept = {
    ...kept,
    values: { ...valuesOf('account'), ...valuesOf('accountPrivate') },
    keywords: lost('accountPrivate') ? kept.keywords : settings.keywords,
    careful: settings.accountPrivate.careful,
  };
  return sameValue(next, kept) ? kept : next;
};

const entryOf = (kept: AccountKept, key: string): Kept | undefined =>
  kept.waiting[key] ?? kept.offer?.[key];

const wordsOf = (kept: AccountKept): string[] => {
  const base = kept.offer
    ? Object.keys(kept.offer)
        .filter((key) => key.startsWith(KEYWORD_PREFIX))
        .map((key) => key.slice(KEYWORD_PREFIX.length))
    : kept.keywords;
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
  // Changed here, to the default too: that is known.
  const careful = kept.careful && side !== undefined && !entry;
  return { value: careful ? side : definition.fallback(), chosen: false, careful };
};

/** The user changed something, to a value as it is kept (`keptValue`). */
export const accountChanged = (
  kept: AccountKept,
  name: SettingName,
  value: unknown,
  at: number
): AccountKept => {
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
  const { offer } = kept;
  if (offer) {
    return PARTS.map((part) => ({
      ask: 'offer',
      account,
      part,
      values: offerOf(offer, part),
      later,
    }));
  }
  const waiting = Object.entries(kept.waiting);
  if (waiting.length === 0) return [];
  const changes = waiting.map(([key, { v, at }]) => ({
    key,
    value: v as SettingChange['value'],
    // One that is ahead by a millisecond for its order is not of the future.
    age: Math.max(0, now - (at ?? now)),
  }));
  return [{ ask: 'set', account, changes }];
};

/** The backend has what this device offered, and says from now on what is in force. */
export const accountOffered = (kept: AccountKept): AccountKept => {
  if (!kept.offer) return kept;
  const next = { ...kept, offer: undefined };
  delete next.offer;
  // Shown until the backend says it itself.
  Object.entries(kept.offer).forEach(([key, { v }]) => {
    if (partOfKey(key) !== undefined && !key.startsWith(KEYWORD_PREFIX) && v !== null) {
      next.values = { ...next.values, [key]: v };
    }
  });
  next.keywords = wordsOf({ ...kept, waiting: {} });
  return next;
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
