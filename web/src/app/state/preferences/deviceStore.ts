import { changeOldStore, readOldStore } from './oldStore';
import { sameValue } from './same';
import { OldStore, SETTING_NAMES, definitionOf, isDeviceSetting } from './table';
import type { Update } from './store';
import type { SettingName, SettingValue } from './values';

type Listener = () => void;

/**
 * The settings kept on this device. A value is there from the first read on:
 * the stored one or the default, never nothing. One that arrives equal keeps
 * its identity, so what shows it does not render again.
 */
export class DeviceStore {
  private old: OldStore;

  private readonly values = new Map<SettingName, unknown>();

  private readonly listeners = new Map<SettingName, Set<Listener>>();

  /** Changes the storage refused: they hold in this page, and go with the next. */
  private readonly unstored = new Map<SettingName, unknown>();

  /**
   * What was chosen before the storage was lost. It goes on showing in this
   * page, and is neither said to be chosen nor written back.
   */
  private readonly lost = new Map<SettingName, unknown>();

  /** Whether the storage has every change made here. */
  keepsAll = true;

  private readonly keepingListeners = new Set<Listener>();

  /** Counts what changed, for `../settings`. */
  changes = 0;

  /** What rooms had set in the old store when the page was loaded. */
  private oldRooms: unknown;

  constructor() {
    this.old = readOldStore().old;
    const notifications = this.old.notificationSettings as { roomOverrides?: unknown } | undefined;
    this.oldRooms = notifications?.roomOverrides;
  }

  get<K extends SettingName>(name: K): SettingValue<K> {
    if (!this.values.has(name)) this.values.set(name, this.read(name));
    return this.values.get(name) as SettingValue<K>;
  }

  /** Whether the old store has a value for it that this version knows. */
  says(name: SettingName): boolean {
    const definition = definitionOf(name);
    return definition.check(definition.fromOld(this.old)) !== undefined;
  }

  set<K extends SettingName>(name: K, update: Update<SettingValue<K>>): void {
    this.setAll({ [name]: update } as unknown as { [N in K]: Update<SettingValue<N>> });
  }

  /** Changes several settings in one step. */
  setAll(updates: { [K in SettingName]?: Update<SettingValue<K>> }): void {
    const next = new Map(this.unstored);
    const put = <K extends SettingName>(name: K, update: Update<SettingValue<K>>) => {
      const value =
        typeof update === 'function'
          ? (update as (value: SettingValue<K>) => SettingValue<K>)(this.get(name))
          : update;
      const checked = definitionOf(name).check(value);
      if (checked !== undefined) next.set(name, checked);
    };
    (Object.keys(updates) as SettingName[]).forEach((name) => put(name, updates[name] as never));
    this.write(next);
  }

  /** Back to the defaults. */
  reset(names: SettingName[]): void {
    const back = <K extends SettingName>(name: K) => ({ [name]: definitionOf(name).fallback() });
    this.setAll(Object.assign({}, ...names.map(back)));
  }

  subscribe(name: SettingName, listener: Listener): () => void {
    const own = this.listeners.get(name) ?? new Set();
    this.listeners.set(name, own);
    own.add(listener);
    return () => own.delete(listener);
  }

  /** Hears when the storage refuses a change, and when it has them all again. */
  subscribeKeeping(listener: Listener): () => void {
    this.keepingListeners.add(listener);
    return () => this.keepingListeners.delete(listener);
  }

  /**
   * Reads the page's storage again: another tab changed it. Nobody chose the
   * defaults by leaving nothing there, or nothing that can be read.
   */
  reload(): void {
    const { old, unreadable } = readOldStore();
    if (unreadable) this.holdOn();
    this.unstored.clear();
    this.take(old);
  }

  /** Goes by what is stored alone. */
  forget(): void {
    this.lost.clear();
    this.unstored.clear();
    this.take(readOldStore().old);
  }

  /** The storage was emptied: what is this device's own is put back, and nothing else. */
  keepOwn(): void {
    const own = SETTING_NAMES.filter((name) => isDeviceSetting(name) && this.says(name)).map(
      (name) => [name, this.get(name)]
    );
    this.forget();
    if (own.length > 0) this.setAll(Object.fromEntries(own));
  }

  /** What rooms had set in the old store, for the first account that takes it over. */
  oldRoomOverrides(): unknown {
    return this.oldRooms;
  }

  /** They have a place of their own now. */
  dropOldRoomOverrides(): void {
    this.oldRooms = undefined;
    this.write(new Map(this.unstored));
  }

  /** The storage lost what was chosen: it goes on showing. */
  private holdOn(): void {
    SETTING_NAMES.filter((name) => this.says(name)).forEach((name) =>
      this.lost.set(name, this.get(name))
    );
  }

  private write(changes: Map<SettingName, unknown>): void {
    // Nobody tells of a storage that was cleared by this page or the browser.
    if (readOldStore().unreadable) this.holdOn();
    const { old, stored } = changeOldStore(
      (before) =>
        Array.from(changes).reduce(
          (soFar, [name, value]) => definitionOf(name).toOld(value as never, soFar),
          before
        ),
      this.old
    );
    this.unstored.clear();
    if (!stored) changes.forEach((value, name) => this.unstored.set(name, value));
    this.take(old);
  }

  /** The value the old store has, or had before it was lost, or the default. */
  private read<K extends SettingName>(name: K): SettingValue<K> {
    const definition = definitionOf(name);
    const lost = this.lost.get(name) as SettingValue<K> | undefined;
    return definition.check(definition.fromOld(this.old)) ?? lost ?? definition.fallback();
  }

  private take(old: OldStore): void {
    this.old = old;
    const changed = SETTING_NAMES.filter((name) => {
      if (!this.values.has(name)) return false;
      const next = this.read(name);
      if (sameValue(next, this.values.get(name))) return false;
      this.values.set(name, next);
      return true;
    });
    if (changed.length > 0) this.changes += 1;
    // All are in place before the first is told.
    changed.forEach((name) =>
      Array.from(this.listeners.get(name) ?? []).forEach((listener) => listener())
    );
    const keepsAll = this.unstored.size === 0;
    if (keepsAll === this.keepsAll) return;
    this.keepsAll = keepsAll;
    Array.from(this.keepingListeners).forEach((listener) => listener());
  }
}
