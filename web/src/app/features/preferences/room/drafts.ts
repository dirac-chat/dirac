import { useCallback } from 'react';
import { atom, useAtom } from 'jotai';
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
