import { useCallback } from 'react';
import { atom, useAtom } from 'jotai';
import { sameValue } from '../../../state/preferences/same';
import { omit } from '../omit';

const draftsAtom = atom<Record<string, unknown>>({});

/**
 * What is changed on a page and waits to be saved, by what it is of. It
 * outlives the page: leaving loses nothing.
 */
export const useDraft = <T extends object | string>(
  key: string
): [T | undefined, (draft: T | undefined | ((now: T | undefined) => T | undefined)) => void] => {
  const [drafts, setDrafts] = useAtom(draftsAtom);
  const set = useCallback(
    (next: T | undefined | ((now: T | undefined) => T | undefined)) =>
      setDrafts((all) => {
        const draft = typeof next === 'function' ? next(all[key] as T | undefined) : next;
        const others = omit(all, key);
        return draft === undefined ? others : { ...others, [key]: draft };
      }),
    [setDrafts, key]
  );
  return [drafts[key] as T | undefined, set];
};

/** What is changed of several things that are saved together, by the name of each. */
type Changes<V> = Record<string, V>;

/** `changes` without those that are as in `settled`; undefined for none. */
const without = <V>(changes: Changes<V> | undefined, settled: Changes<V>) => {
  const left = Object.entries(changes ?? {}).filter(
    ([name, value]) => !(name in settled && sameValue(value, settled[name]))
  );
  return left.length > 0 ? Object.fromEntries(left) : undefined;
};

/** What each of the changes under way was before, by what they are of. */
const underWay = new Map<string, Changes<unknown>>();

/**
 * A draft of several changes. What is changed while they are sent is a change
 * of its own, which waits for the next time, also one that takes back what is
 * on its way. `was` is what a thing is without its change.
 */
export const useChanges = <V>(key: string, was: (name: string) => V | undefined) => {
  const [changes, setDraft] = useDraft<Changes<V>>(key);
  /** Undefined takes a change back. */
  const change = (name: string, value: V | undefined) =>
    setDraft((now) => {
      const next = value === undefined ? (underWay.get(key)?.[name] as V | undefined) : value;
      const others = omit(now ?? {}, name);
      const all = next === undefined ? others : { ...others, [name]: next };
      return Object.keys(all).length > 0 ? all : undefined;
    });
  const discard = () => setDraft(undefined);
  /** Sends the changes with `act`, and keeps those made since. */
  const send = async (act: (sent: Changes<V>) => Promise<unknown>) => {
    if (!changes) return;
    const before = Object.fromEntries(
      Object.keys(changes).flatMap((name) => {
        const value = was(name);
        return value === undefined ? [] : [[name, value]];
      })
    );
    underWay.set(key, before);
    try {
      await act(changes);
      setDraft((now) => without(now, changes));
    } catch (error) {
      // What was taken back is as it was.
      setDraft((now) => without(now, before));
      throw error;
    } finally {
      if (underWay.get(key) === before) underWay.delete(key);
    }
  };
  return { changes, change, discard, send };
};
