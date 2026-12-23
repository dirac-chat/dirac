import { OLD_STORE_KEY, changeOldStore, readOldStore } from './oldStore';
import { sameValue } from './same';
import { OldStore, SETTING_NAMES, definitionOf } from './table';
import type { SettingName, SettingValue } from './values';

type Listener = () => void;
export type Update<T> = T | ((value: T) => T);

/**
 * Every setting, whichever place it is kept in. A value is there from the
 * first read on: the last one this device knew, or the default, never
 * nothing. One that arrives equal keeps its identity, so what shows it does
 * not render again.
 */
export class SettingsStore {
  private old: OldStore;

  private readonly values = new Map<SettingName, unknown>();

  private readonly listeners = new Map<SettingName, Set<Listener>>();

  /** Changes the storage refused: they hold in this page, and go with the next. */
  private readonly unstored = new Map<SettingName, unknown>();

  private hears = false;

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
    this.hearOtherTabs();
    const own = this.listeners.get(name) ?? new Set();
    this.listeners.set(name, own);
    own.add(listener);
    return () => own.delete(listener);
  }

  /** Reads the page's storage again: another tab changed it, or it was cleared. */
  reload(): void {
    this.unstored.clear();
    this.take(readOldStore().old);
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

  /** From the first that wants to know on. */
  private hearOtherTabs(): void {
    if (this.hears) return;
    this.hears = true;
    // Outside of a page there is nothing to hear.
    globalThis.addEventListener?.('storage', (event) => {
      const { key } = event as StorageEvent;
      // No key: another tab emptied the storage.
      if (key === OLD_STORE_KEY || key === null) this.reload();
    });
  }

  private write(changes: Map<SettingName, unknown>): void {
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

  /** The value the old store has, or the default. */
  private read<K extends SettingName>(name: K): SettingValue<K> {
    const definition = definitionOf(name);
    return definition.check(definition.fromOld(this.old)) ?? definition.fallback();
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
  }
}

/** The page's settings. */
export const settings = new SettingsStore();
