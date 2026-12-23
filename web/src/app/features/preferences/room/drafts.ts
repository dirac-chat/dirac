import { useCallback } from 'react';
import { atom, useAtom } from 'jotai';
import { omit } from '../omit';

const draftsAtom = atom<Record<string, unknown>>({});

/**
 * What is changed on a page and waits to be saved, by what it is of. It
 * outlives the page: leaving loses nothing.
 */
export const useDraft = <T>(key: string): [T | undefined, (draft: T | undefined) => void] => {
  const [drafts, setDrafts] = useAtom(draftsAtom);
  const set = useCallback(
    (draft: T | undefined) =>
      setDrafts((all) => {
        const others = omit(all, key);
        return draft === undefined ? others : { ...others, [key]: draft };
      }),
    [setDrafts, key]
  );
  return [drafts[key] as T | undefined, set];
};
