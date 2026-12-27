import {
  chooseEncUrlPreview,
  isEncUrlPreviewKey,
  readEncUrlPreview,
  subscribeEncUrlPreview,
} from '../encUrlPreview';
import { DeviceStore } from './deviceStore';
import { halfOf } from './follow';
import { AccountsLayer, type OldSettings, isLayerKey } from './layer';
import type { AccountPart } from './ofAccount';
import { OLD_STORE_KEY, pageStorage } from './oldStore';
import { sameValue } from './same';
import {
  type LayerState,
  type SetInfo,
  type SettingInfo,
  accountSetIn,
  infoIn,
  shownIn,
  yourSetIn,
} from './shown';
import { definitionOf, isDeviceSetting } from './table';
import type { SettingName, SettingValue } from './values';

export type Update<T> = T | ((value: T) => T);

/** What the user can do about a set of settings. */
export type SetActs = {
  /** Goes by the account's from now on; gives it this device's where it has none. */
  join: () => void;
  /** Keeps this device's own from now on. */
  keepApart: () => void;
  /** For the user's settings: keeps them in another account from now on. */
  follow: (account: string) => void;
  /** The notice about another account's set was seen. */
  sawOther: (account: string) => void;
  /** Writes this device's over a set that cannot be read here (`locked`). */
  overwrite: () => void;
  /** The note was seen. */
  noted: () => void;
};

const nothing = () => undefined;

const infoHere = (chosen: boolean): SettingInfo => ({
  kept: 'device',
  chosen,
  waiting: false,
  careful: false,
});
const [CHOSEN_HERE, DEFAULT_HERE] = [infoHere(true), infoHere(false)];

/** What says nothing of where a set is kept: who is signed in is not known yet. */
const OFF: SetInfo = { state: 'off', differs: [], lessCareful: [], others: [] };

const oldSettings = (device: DeviceStore): OldSettings => ({
  said: (name) => (device.says(name) ? device.get(name) : undefined),
  put: (values) =>
    device.setAll(
      Object.fromEntries(
        Object.entries(values).map(([name, value]) => [
          name,
          value ?? definitionOf(name as SettingName).fallback(),
        ])
      )
    ),
  previews: (account) => {
    const { decided, show } = readEncUrlPreview(account);
    return decided ? show : undefined;
  },
  putPreviews: chooseEncUrlPreview,
});

/**
 * Every setting, wherever it is kept: on this device, or in one of its
 * accounts (`layer`), once those are known. An account's own setting is that of the
 * account named; without one, of the account the user's settings follow.
 */
export class Settings {
  private hears = false;

  private nobodyIsIn = false;

  private layerChanges = 0;

  /** What was worked out of the layer's state, until that changes. */
  private readonly answers = new Map<string, { of: LayerState; value: unknown }>();

  readonly layer: AccountsLayer;

  constructor(readonly device: DeviceStore) {
    this.layer = new AccountsLayer(oldSettings(device), pageStorage());
    // Before everything else that listens.
    this.layer.subscribe(() => {
      this.layerChanges += 1;
    });
    // An older version may have run since.
    this.layer.oldChanged();
  }

  /** Counts what changed, for `../settings`. */
  get changes(): number {
    return this.device.changes + this.layerChanges;
  }

  get<K extends SettingName>(name: K, account?: string): SettingValue<K> {
    const state = this.stateFor(name);
    if (state) {
      const value = this.worked(
        state,
        `value ${name} ${account ?? ''}`,
        () => shownIn(state, name, account).value
      );
      return value as SettingValue<K>;
    }
    if (name === 'encryptedPreviews' && account !== undefined) {
      return readEncUrlPreview(account).show as SettingValue<K>;
    }
    return this.device.get(name);
  }

  /** Whether someone chose it; otherwise it is the default. */
  says(name: SettingName, account?: string): boolean {
    const state = this.stateFor(name);
    if (state) return shownIn(state, name, account).chosen;
    if (name === 'encryptedPreviews') {
      return account !== undefined && readEncUrlPreview(account).decided;
    }
    return this.device.says(name);
  }

  set<K extends SettingName>(name: K, update: Update<SettingValue<K>>, account?: string): void {
    const value =
      typeof update === 'function'
        ? (update as (value: SettingValue<K>) => SettingValue<K>)(this.get(name, account))
        : update;
    const checked = definitionOf(name).check(value);
    if (checked === undefined) return;
    if (this.stateFor(name)) this.layer.set(name, checked, account);
    else if (name !== 'encryptedPreviews') this.device.set(name, checked);
    else if (account !== undefined) chooseEncUrlPreview(account, checked === true);
  }

  /** Changes several settings in one step. */
  setAll(updates: { [K in SettingName]?: Update<SettingValue<K>> }): void {
    const names = Object.keys(updates) as SettingName[];
    const elsewhere = names.filter((name) => this.stateFor(name));
    if (elsewhere.length === 0 || elsewhere.length < names.length) {
      const here = { ...updates };
      elsewhere.forEach((name) => delete here[name]);
      this.device.setAll(here);
    }
    elsewhere.forEach((name) => this.set(name, updates[name] as never));
  }

  /** Back to the defaults. */
  reset(names: SettingName[]): void {
    this.setAll(Object.fromEntries(names.map((name) => [name, definitionOf(name).fallback()])));
  }

  info(name: SettingName, account?: string): SettingInfo {
    const state = this.stateFor(name);
    if (!state) return this.says(name, account) ? CHOSEN_HERE : DEFAULT_HERE;
    return this.worked(state, `info ${name} ${account ?? ''}`, () => infoIn(state, name, account));
  }

  /** The user's settings as a whole (`you`), or those of one account, by its ID. */
  setInfo(of: 'you' | (string & {})): SetInfo {
    const { state } = this.layer;
    if (!state) return OFF;
    return this.worked(state, `set ${of}`, () =>
      of === 'you' ? yourSetIn(state) : accountSetIn(state, of)
    );
  }

  actsOf(of: 'you' | (string & {})): SetActs {
    const { layer } = this;
    const { follow, sawOther } = layer;
    if (of === 'you') {
      const { join, keepApart, overwrite, noted } = layer;
      return { join, keepApart, follow, sawOther, overwrite, noted };
    }
    return {
      join: () => layer.chooseFor(of, 'together'),
      keepApart: () => layer.chooseFor(of, 'apart'),
      follow: nothing,
      sawOther: nothing,
      overwrite: () => layer.chooseFor(of, 'overwrite'),
      noted: () => layer.chooseFor(of, 'noted'),
    };
  }

  subscribe(name: SettingName, listener: () => void): () => void {
    this.hearOtherTabs();
    const stops = [this.device.subscribe(name, listener)];
    if (!isDeviceSetting(name)) stops.push(this.layer.subscribe(listener));
    if (name === 'encryptedPreviews') stops.push(subscribeEncUrlPreview(listener));
    return () => stops.forEach((stop) => stop());
  }

  /**
   * Whether anyone is signed in on this device. What the storage lost goes on
   * showing for them; the next one starts without it.
   */
  someoneIsIn(someone: boolean): void {
    this.nobodyIsIn = !someone;
    if (this.nobodyIsIn) this.device.forget();
  }

  /** Reads the page's storage again. */
  reload(): void {
    this.readDevice();
    this.layer.reload();
    this.layer.oldChanged();
  }

  /**
   * The page's storage was emptied after the last sign-out: nothing of an
   * account's settings comes back with the next change. The look of the
   * device stays, and is nobody's.
   */
  emptied(): void {
    if (this.layer.state) {
      this.device.keepOwn();
      this.layer.begin();
    } else this.device.forget();
  }

  /**
   * Whether a part of an account's own settings is what its backend says it
   * is, and not this page's own.
   */
  keptBy(account: string, part: AccountPart): boolean {
    const kept = this.layer.state?.kept.get(account);
    return kept !== undefined && kept.own?.[part] === undefined;
  }

  /** Whether this device takes its settings from an account, and does not know them yet. */
  awaits(account: string): boolean {
    const you = this.layer.state?.you;
    if (you?.follows !== account) return false;
    const { state, how } = you.halves.you;
    return state === 'starting' && (how === 'take' || how === 'join');
  }

  /**
   * Whether this device does not know yet what the account has for one of the
   * user's settings, and nobody chose it here. Not where it cannot read them.
   */
  isUnheard(name: SettingName): boolean {
    const { state } = this.layer;
    const half = halfOf(name);
    if (!state || !half) return false;
    const { follows, halves, own } = state.you;
    const locked = state.known.get(follows ?? '')?.[half].locked;
    return halves[half].state === 'starting' && !own[name] && locked === undefined;
  }

  /** What rooms had set in the old store, for the first account that takes it over. */
  oldRoomOverrides(): unknown {
    return this.device.oldRoomOverrides();
  }

  /** They have a place of their own now. */
  dropOldRoomOverrides(): void {
    this.device.dropOldRoomOverrides();
  }

  /** What is known of the accounts' settings, for one that an account keeps. */
  private stateFor(name: SettingName): LayerState | undefined {
    return isDeviceSetting(name) ? undefined : this.layer.state;
  }

  /** `work`, done once until something changes; what is equal stays the same object. */
  private worked<T>(of: LayerState, key: string, work: () => T): T {
    const last = this.answers.get(key);
    if (last?.of === of) return last.value as T;
    const now = work();
    const value = last && sameValue(last.value, now) ? (last.value as T) : now;
    this.answers.set(key, { of, value });
    return value;
  }

  private readDevice(): void {
    if (this.nobodyIsIn) this.device.forget();
    else this.device.reload();
  }

  /** From the first that wants to know on. */
  private hearOtherTabs(): void {
    if (this.hears) return;
    this.hears = true;
    // Outside of a page there is nothing to hear.
    globalThis.addEventListener?.('storage', (event) => {
      const { key } = event as StorageEvent;
      // No key: another tab emptied the storage.
      if (key === null) this.reload();
      else if (key === OLD_STORE_KEY) {
        this.readDevice();
        this.layer.oldChanged();
      } else if (isLayerKey(key)) this.layer.reload();
      else if (isEncUrlPreviewKey(key)) this.layer.oldChanged();
    });
  }
}

/** The page's settings. */
export const settings = new Settings(new DeviceStore());
