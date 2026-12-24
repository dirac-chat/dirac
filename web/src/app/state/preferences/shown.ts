import type {
  AccountSettings,
  SettingsLock,
  SettingsNote,
  SettingsProblem,
} from '../../../backend/protocol.gen';
import { HALVES, type You, differsFrom, halfOf, keptOf, nameOf, others, shownOf } from './follow';
import {
  type AccountKept,
  type AccountPart,
  accountDiffers,
  accountShown,
  unknownAccount,
  wordKey,
} from './ofAccount';
import { carefulOf, definitionOf, isAccountSetting, isSettingName, partOf } from './table';
import type { SettingName } from './values';

/** What a page may want to say beside a setting. */
export type SettingInfo = {
  /** Where the value is kept: only here, in an account, or encrypted there. */
  kept: 'device' | 'account' | 'encrypted';
  /** The account it is kept in. */
  keptIn?: string;
  /** Someone chose it, on this device or another; otherwise it is the default. */
  chosen: boolean;
  /** Changed here, and the homeserver does not have it yet. */
  waiting: boolean;
  /** Why the homeserver does not take it. */
  problem?: SettingsProblem;
  /** Why this device cannot read or write what the account has. */
  locked?: SettingsLock;
  /**
   * It is on its careful side because this device does not know what the
   * user chose, not because anyone chose it.
   */
  careful: boolean;
};

/**
 * What a set of settings goes by on this device.
 * - `off`: it is not known yet which accounts are signed in.
 * - `alone`: no account is signed in.
 * - `starting`: what the account has is not known yet; the device's own show.
 * - `together`: the same as on the user's other devices.
 * - `undecided`: set up differently from the account; the device's own show
 *   until the user chooses (`join` or `keepApart`).
 * - `apart`: the device keeps its own, as the user chose.
 */
export type SetState = 'off' | 'alone' | 'starting' | 'together' | 'undecided' | 'apart';

/** What is to be said of a set. */
export type SetInfo = {
  state: SetState;
  /** The account they are kept in. */
  keptIn?: string;
  /** The settings in which this device differs, while it does. */
  differs: SettingName[];
  /** Those of them that are private and become less careful with `join`: named before it is pressed. */
  lessCareful: SettingName[];
  /** For the user's settings: other accounts here that have a set that differs. */
  others: { account: string; seen: boolean }[];
  /** Something to say once; `noted` ends it. */
  note?: SettingsNote;
  /** Why the set cannot be read or written now. */
  locked?: SettingsLock;
};

/** All that is known of the settings accounts keep. */
export type LayerState = {
  you: You;
  /** By account: what this page keeps of its settings. */
  kept: ReadonlyMap<string, AccountKept>;
  /** By account: what its backend says, once it has. */
  known: ReadonlyMap<string, AccountSettings>;
};

type Shown = { value: unknown; chosen: boolean; careful: boolean };

export const shownIn = (state: LayerState, name: SettingName, account?: string): Shown => {
  if (!isAccountSetting(name)) {
    const chosen = keptOf(state.you.own, name) !== null;
    // Their careful side is what shows without a choice anyway.
    const part = carefulOf(name) === undefined ? undefined : partOf(name);
    const said = part && state.known.get(state.you.follows ?? '')?.[part];
    return {
      value: shownOf(state.you.own, name),
      chosen,
      careful: !chosen && said?.careful === true,
    };
  }
  // Of an account this page has not taken in yet nothing is known either.
  const kept = state.kept.get(account ?? state.you.follows ?? '') ?? (account && unknownAccount());
  if (kept) return accountShown(kept, name);
  return { value: definitionOf(name).fallback(), chosen: false, careful: false };
};

const isWaiting = (state: LayerState, name: SettingName, account: string): boolean =>
  isAccountSetting(name)
    ? Object.keys(state.kept.get(account)?.waiting ?? {}).some(
        (key) => key === name || (name === 'keywords' && key.startsWith(wordKey('')))
      )
    : state.you.waiting.some((key) => nameOf(key) === name);

export const infoIn = (state: LayerState, name: SettingName, account?: string): SettingInfo => {
  const { chosen, careful } = shownIn(state, name, account);
  const part = partOf(name);
  const half = halfOf(name);
  const keptIn = half ? state.you.follows : account ?? state.you.follows;
  if (part === undefined || keptIn === undefined) {
    return { kept: 'device', chosen, careful, waiting: false };
  }
  const said = state.known.get(keptIn)?.[part];
  const locked = said?.locked;
  // Shown on this device alone, also where it goes by the account.
  if (half && state.you.own[name]?.mine) {
    return { kept: 'device', chosen, careful, waiting: false, locked };
  }
  const own = state.kept.get(keptIn)?.own?.[part as AccountPart];
  const goesBy = half ? state.you.halves[half].state : own ?? said?.state;
  if ((goesBy ?? 'together') !== 'together') {
    return { kept: 'device', chosen, careful, waiting: false, locked };
  }
  return {
    kept: part === 'you' || part === 'account' ? 'account' : 'encrypted',
    keptIn,
    chosen,
    careful,
    waiting: said?.waiting === true || isWaiting(state, name, keptIn),
    problem: said?.problem,
    locked,
  };
};

const unique = <T>(list: readonly T[]): T[] => Array.from(new Set(list));

/** Of names that differ, those on their careful side here: with two sides, the account's is the other. */
const lessCarefulOf = (state: LayerState, names: readonly SettingName[], account?: string) =>
  names.filter((name) => {
    const side = carefulOf(name);
    return side !== undefined && shownIn(state, name, account).value === side;
  });

export const accountSetIn = (state: LayerState, account: string): SetInfo => {
  const said = state.known.get(account);
  if (!said) {
    return { state: 'starting', keptIn: account, differs: [], lessCareful: [], others: [] };
  }
  const kept = state.kept.get(account);
  const parts = (['account', 'accountPrivate'] as const).map((part) => {
    const own = kept?.own?.[part];
    if (kept && own) {
      const isKnown = own !== 'starting' && said[part].kept !== 'unknown';
      return { state: own, differs: isKnown ? accountDiffers(kept, said, part) : [] };
    }
    return said[part];
  });
  const is = (one: SetState) => parts.some((part) => part.state === one);
  const differs = unique(
    parts.flatMap((part) => part.differs).map((key) => (isSettingName(key) ? key : 'keywords'))
  );
  return {
    state: (is('undecided') && 'undecided') || (is('apart') && 'apart') || parts[0].state,
    keptIn: account,
    differs,
    lessCareful: lessCarefulOf(state, differs, account),
    others: [],
    note: said.accountPrivate.note,
    locked: said.account.locked ?? said.accountPrivate.locked,
  };
};

/**
 * The user's settings, with the levels and keywords of their accounts: one
 * question where a device is set up differently, not one for each.
 */
export const yourSetIn = (state: LayerState): SetInfo => {
  const { you, known } = state;
  const said = you.follows === undefined ? undefined : known.get(you.follows);
  const accounts = Array.from(known.keys(), (account) => accountSetIn(state, account));
  const asked =
    HALVES.some((half) => you.halves[half].state === 'undecided') ||
    accounts.some((one) => one.state === 'undecided');
  // One of them alone, too: what it keeps to itself is offered to be given up.
  const isApart = accounts.some((one) => one.state === 'apart');
  const differs = said ? HALVES.flatMap((half) => differsFrom(you, half, said)) : [];
  return {
    state: (asked && 'undecided') || (isApart && 'apart') || you.halves.you.state,
    keptIn: you.follows,
    differs: unique([...differs, ...accounts.flatMap((one) => one.differs)]),
    lessCareful: unique([
      ...lessCarefulOf(state, differs),
      ...accounts.flatMap((one) => one.lessCareful),
    ]),
    others: others(you, known),
    note: said?.youPrivate.note ?? accounts.find((one) => one.note !== undefined)?.note,
    locked: said?.you.locked ?? said?.youPrivate.locked,
  };
};
