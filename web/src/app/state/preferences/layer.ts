import {
  EXPLORE_SERVER_PREFIX,
  KEYWORD_PREFIX,
  type AccountSettings,
  type ChooseSettingsParams,
  type OfferSettingsParams,
  type SetSettingsParams,
  type SettingChange,
  type SettingsChoice,
  type SettingsOffered,
  type SettingsPart,
} from '../../../backend/protocol.gen';
import * as follow from './follow';
import * as ofAccount from './ofAccount';
import { sameValue } from './same';
import type { LayerState } from './shown';
import { SETTING_NAMES, isAccountSetting, keptValue, partOf } from './table';
import type { SettingName } from './values';

/** What the backend of an account is asked. */
export type Requests = {
  set: (account: string, params: SetSettingsParams) => Promise<unknown>;
  offer: (account: string, params: OfferSettingsParams) => Promise<SettingsOffered>;
  choose: (account: string, params: ChooseSettingsParams) => Promise<unknown>;
};

/** The settings as they were kept before accounts kept any, which older versions go on using. */
export type OldSettings = {
  /** What it says; undefined when it says nothing. */
  said: (name: SettingName) => unknown;
  put: (values: { [K in SettingName]?: unknown }) => void;
  /** What an account answered about previews in encrypted rooms, if it did. */
  previews: (account: string) => boolean | undefined;
  putPreviews: (account: string, show: boolean) => void;
};

type PageStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export const YOU_KEY = 'settingsOfYou';
const ACCOUNT_KEY = 'settingsOf@';
export const accountSettingsKey = (account: string): string => `settingsOf${account}`;
export const isLayerKey = (key: string): boolean => key === YOU_KEY || key.startsWith(ACCOUNT_KEY);

type StoredYou = {
  you: follow.You;
  /** What the old store was given last: what it says otherwise is an older version's change. */
  gave: Record<string, unknown>;
};

/** The names the old store has a place for that an account keeps now. */
const COPIED = SETTING_NAMES.filter(
  (name) => partOf(name) !== undefined && name !== 'encryptedPreviews'
);
/** After how long what a backend did not take is asked again. */
const ASK_AGAIN = 30_000;

/** How long a backend's word about what it stored is waited for. */
const NEXT_WORD = 2_000;

type Answered = { key: string; hear: (account: string, said: AccountSettings) => void };

const parsed = (text: string | null): Record<string, unknown> => {
  try {
    const value: unknown = JSON.parse(text ?? 'null');
    return typeof value === 'object' && value !== null ? { ...value } : {};
  } catch {
    // Damaged: it starts over.
    return {};
  }
};

const sameKept = <V>(a: ReadonlyMap<string, V>, b: ReadonlyMap<string, V>): boolean =>
  a.size === b.size && Array.from(a).every(([account, kept]) => b.get(account) === kept);

const shownActivity = (state: LayerState, account: string): boolean => {
  const kept = state.kept.get(account);
  return !kept || ofAccount.accountShown(kept, 'activity').value === true;
};

/** Whether nobody has chosen to hide it: hidden for want of an answer is no choice. */
const mayShowActivity = (state: LayerState, account: string): boolean => {
  const kept = state.kept.get(account);
  return !kept || shownActivity(state, account) || ofAccount.accountShown(kept, 'activity').careful;
};

/**
 * Whether a private setting is on its careful side only because the account
 * has said nothing of it, so far or that can be read.
 */
const isUnsaid = (kept: ofAccount.AccountKept, name: SettingName): boolean =>
  ofAccount.accountShown(kept, name).careful && (kept.values[name] ?? null) === null;

/** Whether the activity is hidden only until it is known what was chosen. */
const hiddenForNow = (state: LayerState, account: string): boolean => {
  const kept = state.kept.get(account);
  return kept !== undefined && isUnsaid(kept, 'activity');
};

/** Whether a backend says what was changed. */
const saysSo = (said: AccountSettings, { key, value }: SettingChange): boolean => {
  if (key.startsWith(KEYWORD_PREFIX)) {
    return said.keywords.includes(key.slice(KEYWORD_PREFIX.length)) === (value !== null);
  }
  if (key.startsWith(EXPLORE_SERVER_PREFIX)) {
    const server = key.slice(EXPLORE_SERVER_PREFIX.length);
    return said.exploreServers.includes(server) === (value !== null);
  }
  const part = partOf(key as SettingName);
  return part !== undefined && sameValue(said[part].values[key] ?? null, value);
};

const previewsIn = (kept: ofAccount.AccountKept) =>
  ofAccount.accountShown(kept, 'encryptedPreviews');

/**
 * Whether a no in the old store is an older version's: this one writes there
 * what the account says (`keep`), once it says something. An account that
 * signs in again finds nothing of its last time there: the sign-out clears it
 * (`forgetEncUrlPreview`), or a no from then would count as a new one.
 */
const isNoOfOlder = (kept: ofAccount.AccountKept): boolean =>
  previewsIn(kept).value === true || isUnsaid(kept, 'encryptedPreviews');

/**
 * The settings that accounts keep, as every tab of this device shows them:
 * the state (`follow.ts`, `ofAccount.ts`) with its storage, what is asked of
 * the backends, and the copy for older versions.
 */
export class AccountsLayer {
  /** Undefined until the accounts of this device were known once. */
  state: LayerState | undefined;

  private gave: Record<string, unknown> = {};

  /** The accounts of this device were named to this page. */
  private whoIsKnown = false;

  private requests: Requests | undefined;

  /** What is being asked, or was answered and shows with the backend's next word. */
  private readonly asking = new Set<string>();

  /** Changes the backend stored and has not said yet. */
  private answered: Answered[] = [];

  /** The storage refused the last write: what this page has is newer. */
  private unwritten = false;

  private again: ReturnType<typeof setTimeout> | undefined;

  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly old: OldSettings,
    private readonly storage: PageStorage | undefined,
    private readonly now: () => number = Date.now
  ) {
    this.load();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // ---- what happened

  /** The accounts signed in on this device, in their order, once that is known. */
  accountsAre(accounts: readonly string[]): void {
    const before = this.latest();
    const kept = new Map<string, ofAccount.AccountKept>();
    accounts.forEach((account) =>
      kept.set(
        account,
        before?.kept.get(account) ??
          // One that signs in later starts with its own settings.
          (before ? this.readAccount(account) : ofAccount.unknownAccount(this.offerOf(account)))
      )
    );
    const known = new Map(Array.from(before?.known ?? []).filter(([one]) => kept.has(one)));
    const you = before
      ? follow.accountsAre(before.you, accounts)
      : follow.begin(
          this.oldEntries((name) => !isAccountSetting(name)),
          accounts
        );
    this.whoIsKnown = true;
    this.keep(this.takeRefused({ you, kept, known }));
    this.oldChanged();
  }

  /** The backend of an account said what it knows. */
  heard(account: string, settings: AccountSettings): void {
    const state = this.latest();
    if (!state?.kept.has(account)) return;
    this.state = { ...state, known: new Map(state.known).set(account, settings) };
    this.answered.forEach((one) => one.hear(account, settings));
    const { you, kept, known } = this.state;
    const now = kept.get(account);
    this.keep({
      you: follow.heard(you, account, known),
      kept: now ? new Map(kept).set(account, ofAccount.accountHeard(now, settings)) : kept,
      known,
    });
  }

  /** The way to the backends is open; undefined when it closes. */
  connect(requests: Requests | undefined): void {
    this.requests = requests;
    this.ask();
  }

  /** After the last sign-out the storage was emptied: the look stays, and is nobody's. */
  begin(): void {
    const { state } = this;
    if (!state) return;
    this.gave = {};
    this.keep({ you: follow.accountsAre(state.you, []), kept: new Map(), known: new Map() }, true);
  }

  /** The page's storage was changed by another tab, or cleared. */
  reload(): void {
    this.load();
    this.tell();
  }

  /**
   * The old store says something else than it did: an older version changed
   * it, or this one. What holds for every account is taken once it is known
   * who they are, and until then counts as not looked at.
   */
  oldChanged(): void {
    const { state } = this;
    if (!state) return;
    const news = COPIED.flatMap((name) => {
      const said = this.old.said(name);
      if (said === undefined || (name === 'activity' && !this.whoIsKnown)) return [];
      const value = keptValue(name, said);
      return sameValue(value, this.gave[name] ?? null) ? [] : [[name, value] as const];
    });
    const next = this.takeRefused(news.reduce(this.takeOld, state));
    const isYesOnlyThere = ([account, kept]: [string, ofAccount.AccountKept]) =>
      this.old.previews(account) === true &&
      previewsIn(kept).chosen &&
      previewsIn(kept).value !== true;
    if (news.length === 0 && next === state && !Array.from(state.kept).some(isYesOnlyThere)) return;
    // What is not taken from there is put right.
    this.gave = { ...this.gave, ...Object.fromEntries(news) };
    this.keep(next, true);
  }

  // ---- what the user does

  set(name: SettingName, value: unknown, account?: string): void {
    const state = this.latest();
    if (state) this.keep(this.changedIn(state, name, keptValue(name, value), account));
  }

  readonly join = (): void => {
    if (!this.state) return;
    // Written to several homeservers in the same second, a keyword would show
    // that the accounts are one person's.
    this.eachAccount('together', (kept, said, later) =>
      ofAccount.accountJoined(kept, said, this.now(), later)
    );
    this.you(follow.join);
  };

  readonly keepApart = (): void => {
    if (!this.state) return;
    this.eachAccount('apart', ofAccount.accountApart);
    this.you(follow.keepApart);
  };

  readonly follow = (account: string): void => this.you((you) => follow.follow(you, account));

  readonly sawOther = (account: string): void => this.you((you) => follow.sawOther(you, account));

  /** Writes this device's over what cannot be read here. */
  readonly overwrite = (): void => this.chooseForYours('overwrite');

  readonly noted = (): void => {
    this.chooseForYours('noted');
    this.chooseForAccounts('noted');
  };

  /** For the settings that are one account's own. */
  chooseFor(account: string, choice: SettingsChoice): void {
    this.choose(account, 'account', choice);
    this.choose(account, 'accountPrivate', choice);
  }

  // ---- inside

  private you(change: (you: follow.You) => follow.You): void {
    const state = this.latest();
    if (!state) return;
    const you = change(state.you);
    // What is known of the account decides at once what becomes of it.
    const heard = you.follows === undefined ? you : follow.heard(you, you.follows, state.known);
    this.keep({ ...state, you: heard });
  }

  private choose(account: string, part: SettingsPart, choice: SettingsChoice): void {
    // The backend's next word shows what became of it. One that does not
    // answer has changed nothing, and the question stays.
    this.requests?.choose(account, { part, choice }).catch(() => undefined);
  }

  private chooseForYours(choice: SettingsChoice): void {
    const account = this.state?.you.follows;
    if (account !== undefined) follow.HALVES.forEach((part) => this.choose(account, part, choice));
  }

  /** The user chose for the accounts' own settings. */
  private eachAccount(
    choice: SettingsChoice,
    change: (
      kept: ofAccount.AccountKept,
      said: AccountSettings | undefined,
      later: boolean
    ) => ofAccount.AccountKept
  ): void {
    const state = this.latest();
    if (!state) return;
    const { known, you } = state;
    const kept = Array.from(state.kept);
    const next = kept.map(
      ([account, one]) =>
        [account, change(one, known.get(account), account !== you.follows)] as const
    );
    this.keep({ ...state, kept: new Map(next) });
    // Two devices gave the account settings in the same moment: that question
    // is the backend's, and ends once this page has what it keeps.
    kept.forEach(([account, one]) =>
      (['account', 'accountPrivate'] as const).forEach((part) => {
        const isAsked = known.get(account)?.[part].state === 'undecided';
        if (isAsked && !one.own?.[part]) this.choose(account, part, choice);
      })
    );
  }

  private chooseForAccounts(choice: SettingsChoice): void {
    Array.from(this.state?.kept.keys() ?? []).forEach((account) => this.chooseFor(account, choice));
  }

  private changedIn(
    state: LayerState,
    name: SettingName,
    value: unknown,
    account = state.you.follows
  ): LayerState {
    if (!isAccountSetting(name)) {
      return { ...state, you: follow.changed(state.you, name, value, this.now()) };
    }
    const kept = account === undefined ? undefined : state.kept.get(account);
    if (account === undefined || !kept) return state;
    const next = ofAccount.accountChanged(kept, name, value, this.now());
    return { ...state, kept: new Map(state.kept).set(account, next) };
  }

  /**
   * A change an older version made. An old tab writes everything it holds,
   * also what it never heard was changed: a private setting is taken only
   * toward its careful side, and of lists only what was added. It is one
   * also where nobody can say yet what the account has: it waits for that.
   */
  private readonly takeOld = (
    state: LayerState,
    [name, value]: readonly [SettingName, unknown]
  ): LayerState => {
    switch (name) {
      case 'askBeforeLinks':
        return value === null ? this.changedIn(state, name, value) : state;
      case 'activity':
        // The one switch there hides it in every account.
        return value === false
          ? Array.from(state.kept.keys()).reduce(
              (soFar, account) =>
                mayShowActivity(soFar, account)
                  ? this.changedIn(soFar, name, value, account)
                  : soFar,
              state
            )
          : state;
      case 'keywords': {
        const kept = state.kept.get(state.you.follows ?? '');
        if (!kept) return state;
        const now = ofAccount.accountShown(kept, name).value as string[];
        const added = ((value ?? []) as string[]).filter((word) => !now.includes(word));
        return added.length > 0 ? this.changedIn(state, name, [...now, ...added]) : state;
      }
      case 'exploreServers': {
        const now = follow.shownOf(state.you.own, name) as string[];
        const added = ((value ?? []) as string[]).filter((server) => !now.includes(server));
        return added.length > 0 ? this.changedIn(state, name, [...now, ...added]) : state;
      }
      case 'keywordMatch':
        return state;
      default:
        return this.changedIn(state, name, value);
    }
  };

  /**
   * Previews in encrypted rooms that an older version turned off. Each
   * account has an answer of its own there, and this version writes its own
   * with every change (`keep`): a no against a yes here, or while nobody can
   * say what the account has, is an older one's.
   */
  private takeRefused(state: LayerState): LayerState {
    return Array.from(state.kept).reduce(
      (soFar, [account, kept]) =>
        isNoOfOlder(kept) && this.old.previews(account) === false
          ? this.changedIn(soFar, 'encryptedPreviews', false, account)
          : soFar,
      state
    );
  }

  /** What the old store says that is not the default. */
  private oldEntries(of: (name: SettingName) => boolean): follow.Entries {
    const entries: follow.Entries = {};
    COPIED.filter(of).forEach((name) => {
      const said = this.old.said(name);
      const value = said === undefined ? null : keptValue(name, said);
      if (value !== null) entries[name] = { v: value };
    });
    return entries;
  }

  private offerOf(account: string): Record<string, follow.Kept> | undefined {
    const { keywords, ...entries } = this.oldEntries(isAccountSetting);
    const offer = entries as Record<string, follow.Kept>;
    ((keywords?.v ?? []) as string[]).forEach((word) => {
      offer[ofAccount.wordKey(word)] = { v: true };
    });
    const previews = this.old.previews(account);
    if (previews !== undefined) offer.encryptedPreviews = { v: previews };
    return Object.keys(offer).length > 0 ? offer : undefined;
  }

  /** Takes a state: keeps it, copies it for older versions, tells the page, and asks what is to be asked. */
  private keep(next: LayerState, copy = false): void {
    const before = this.state;
    this.state = next;
    const gives = this.copyOf(next);
    const nothingToKeep =
      before?.you === next.you &&
      sameKept(before.kept, next.kept) &&
      Object.keys(gives).length === 0;
    if (!copy && before && nothingToKeep) {
      // Only what a backend knows is new.
      this.tell();
      this.ask();
      return;
    }
    const gave = { ...this.gave, ...gives };
    const youChanged = !sameValue(before?.you, next.you) || Object.keys(gives).length > 0;
    this.gave = gave;
    // What was lost goes back whole, or another tab would find half of it.
    const lost = before !== undefined && this.read(YOU_KEY) === null;
    if (youChanged || copy || lost)
      this.write(YOU_KEY, { you: next.you, gave } satisfies StoredYou);
    next.kept.forEach((kept, account) => {
      if (lost || before?.kept.get(account) !== kept) this.write(accountSettingsKey(account), kept);
    });
    before?.kept.forEach((_, account) => {
      if (!next.kept.has(account)) this.remove(accountSettingsKey(account));
    });
    // After the record: another tab that hears of this finds it was us. The
    // answers go first, as that tab looks at both when it hears of the rest.
    next.kept.forEach((kept, account) => {
      const { value, chosen } = previewsIn(kept);
      const was = before?.kept.get(account);
      const there = this.old.previews(account);
      // A no of an older version is taken with the next look at it.
      const refused = there === false && was !== undefined && isNoOfOlder(was);
      if (chosen && !(value === true && refused) && there !== value) {
        this.old.putPreviews(account, value === true);
      }
    });
    if (Object.keys(gives).length > 0) this.old.put(gives);
    this.tell();
    this.ask();
  }

  /** What the old store does not have yet of what shows. */
  private copyOf(state: LayerState): Record<string, unknown> {
    const followed = state.kept.get(state.you.follows ?? '');
    const copy: Record<string, unknown> = {};
    COPIED.forEach((name) => {
      let value: unknown;
      if (!isAccountSetting(name)) value = follow.keptOf(state.you.own, name);
      else if (name === 'activity') {
        // One switch there for all: it hides as soon as one of them does.
        const hiding = Array.from(state.kept.keys()).filter((one) => !shownActivity(state, one));
        // Nobody chose that: it would come back as a choice of an older version.
        if (hiding.length > 0 && hiding.every((one) => hiddenForNow(state, one))) return;
        value = hiding.length > 0 ? false : null;
      } else {
        value = followed ? keptValue(name, ofAccount.accountShown(followed, name).value) : null;
      }
      if (!sameValue(value, this.gave[name] ?? null)) copy[name] = value;
    });
    return copy;
  }

  /**
   * The state with what another tab changed a moment ago: each change is made
   * to what is stored, so that none undoes another.
   */
  private latest(): LayerState | undefined {
    if (this.storage && !this.unwritten) this.load();
    return this.state;
  }

  private tell(): void {
    Array.from(this.listeners).forEach((listener) => listener());
  }

  private load(): void {
    const stored = parsed(this.read(YOU_KEY));
    const you = follow.readYou(stored.you);
    // Nothing yet, or lost: this page goes on with what it has, and stores it
    // with the next change.
    if (!you) return;
    const accounts = Array.from(this.state?.kept.keys() ?? []);
    const { gave } = stored;
    this.gave = typeof gave === 'object' && gave !== null ? { ...gave } : {};
    const kept = new Map<string, ofAccount.AccountKept>();
    accounts.forEach((account) => kept.set(account, this.readAccount(account)));
    const { follows } = you;
    // Before the accounts are known, the one followed shows as last time.
    if (follows !== undefined && !kept.has(follows)) kept.set(follows, this.readAccount(follows));
    this.state = { you, kept, known: this.state?.known ?? new Map() };
  }

  /** What the page knew last of an account. */
  private readAccount(account: string): ofAccount.AccountKept {
    return ofAccount.readAccount(parsed(this.read(accountSettingsKey(account))));
  }

  private read(key: string): string | null {
    try {
      return this.storage?.getItem(key) ?? null;
    } catch {
      return null;
    }
  }

  private write(key: string, value: unknown): void {
    try {
      this.storage?.setItem(key, JSON.stringify(value));
      this.unwritten = false;
    } catch {
      // It holds in this page, and the backend has it soon.
      this.unwritten = true;
    }
  }

  private remove(key: string): void {
    try {
      this.storage?.removeItem(key);
    } catch {
      // Nothing was kept.
    }
  }

  // ---- asking the backends

  private ask(): void {
    const { state, requests } = this;
    if (!state || !requests) return;
    const now = this.now();
    follow.asks(state.you, state.known, now).forEach((one) => this.askYours(one, requests));
    state.kept.forEach((kept, account) => {
      if (!state.known.has(account)) return;
      const later = account !== state.you.follows;
      this.askAccounts(account, ofAccount.accountAsks(account, kept, later, now), requests);
    });
  }

  private askYours(one: follow.Ask, requests: Requests): void {
    const { account } = one;
    if (one.ask === 'choose') {
      const { part, choice } = one;
      this.once(`${account} ${part} choose`, () => requests.choose(account, { part, choice }));
    } else if (one.ask === 'offer') {
      const { part, values, later } = one;
      const key = `${account} ${part} offer`;
      const word = this.state?.known.get(account);
      this.once(
        key,
        () => requests.offer(account, { part, values, later }),
        (answer) => {
          const isNews = this.state?.known.get(account) !== word;
          if (answer.outcome !== 'waits') {
            this.you((you) => follow.offered(you, account, part, answer));
            // Not again before it has spoken; it may have since.
          } else if (isNews) this.ask();
          else this.holdUntilWord(key, account);
        }
      );
    } else {
      const { changes } = one;
      const key = `${account} you set`;
      this.once(
        key,
        () => requests.set(account, { changes }),
        () =>
          this.withNextWord(key, account, changes, () =>
            this.you((you) => follow.stored(you, account, changes))
          )
      );
    }
  }

  private askAccounts(
    account: string,
    list: readonly ofAccount.AccountAsk[],
    requests: Requests
  ): void {
    const offers = list.flatMap((one) =>
      one.ask === 'offer' ? [{ part: one.part, values: one.values, later: one.later }] : []
    );
    if (offers.length > 0) {
      const key = `${account} account offer`;
      const word = this.state?.known.get(account);
      this.once(
        key,
        () => Promise.all(offers.map((offer) => requests.offer(account, offer))),
        (answers) => {
          const is = (what: SettingsOffered['outcome']) =>
            offers.filter((_, index) => answers[index].outcome === what).map(({ part }) => part);
          const left = Object.fromEntries([
            ...is('waits').map((part) => [part, 'starting'] as const),
            ...is('differs').map((part) => [part, 'undecided'] as const),
          ]);
          // Not again before it has spoken; it may have since.
          const isNews = this.state?.known.get(account) !== word;
          if (is('waits').length > 0 && !isNews) this.holdUntilWord(key, account);
          this.account(account, (kept, said) => {
            const parts = offers.map(({ part }) => part);
            const taken = ofAccount.accountOffered(kept, left, parts);
            // What the backend took it says itself.
            return is('given').length > 0 ? taken : ofAccount.accountSays(taken, said);
          });
        }
      );
    }
    list.forEach((one) => {
      if (one.ask !== 'set') return;
      const { changes, later } = one;
      const key = `${account} account set`;
      this.once(
        key,
        () => requests.set(account, { changes, later }),
        () =>
          this.withNextWord(key, account, changes, () =>
            this.account(account, (kept) => ofAccount.accountStored(kept, changes))
          )
      );
    });
  }

  private account(
    account: string,
    change: (kept: ofAccount.AccountKept, said: AccountSettings) => ofAccount.AccountKept
  ): void {
    const state = this.latest();
    const kept = state?.kept.get(account);
    const said = state?.known.get(account);
    if (!state || !kept || !said) return;
    this.keep({ ...state, kept: new Map(state.kept).set(account, change(kept, said)) });
  }

  /** Makes one request of a kind at a time. One that fails is made again later. */
  private once<T>(key: string, request: () => Promise<T>, settle?: (answer: T) => void): void {
    if (this.asking.has(key)) return;
    this.asking.add(key);
    request().then(
      (answer) => {
        this.asking.delete(key);
        settle?.(answer);
      },
      () => {
        this.asking.delete(key);
        this.again ??= setTimeout(() => {
          this.again = undefined;
          this.ask();
        }, ASK_AGAIN);
      }
    );
  }

  /** Asks nothing of this kind again before the backend has spoken, or some time. */
  private holdUntilWord(key: string, account: string): void {
    this.asking.add(key);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const free = () => {
      clearTimeout(timer);
      this.answered = this.answered.filter((one) => one.key !== key);
      this.asking.delete(key);
    };
    timer = setTimeout(() => {
      free();
      this.ask();
    }, ASK_AGAIN);
    const hear = (from: string) => {
      if (from === account) free();
    };
    this.answered = [...this.answered, { key, hear }];
  }

  /**
   * Settles changes the backend stored once it says them: what it said
   * before it had them may still be on its way, and would show for a moment.
   * Not said by its second word or soon, something else took their place.
   */
  private withNextWord(
    key: string,
    account: string,
    changes: readonly SettingChange[],
    settle: () => void
  ): void {
    const isSaid = (said: AccountSettings | undefined) =>
      said !== undefined && changes.every((change) => saysSo(said, change));
    if (isSaid(this.state?.known.get(account))) {
      settle();
      return;
    }
    this.asking.add(key);
    let words = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = () => {
      clearTimeout(timer);
      this.answered = this.answered.filter((one) => one.key !== key);
      this.asking.delete(key);
      settle();
    };
    const hear = (from: string, said: AccountSettings) => {
      if (from !== account) return;
      words += 1;
      if (words > 1 || isSaid(said)) done();
    };
    this.answered = [...this.answered, { key, hear }];
    timer = setTimeout(done, NEXT_WORD);
  }
}
