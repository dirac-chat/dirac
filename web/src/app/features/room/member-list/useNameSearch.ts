import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Member } from '../../../../backend/protocol.gen';
import { useAsyncSearch } from '../../../hooks/useAsyncSearch';
import { memberSearchStrings } from '../memberList';
import { ANYWHERE, answers, closestFirst } from './memberSearch';

/** So long after the last key the search begins, in ms. */
const TYPED_MS = 200;

export type NameSearch = {
  /** What the field holds. */
  text: string;
  type: (text: string) => void;
  /** Empties the field and ends the search at once. */
  clear: () => void;
  /** Whom the last search found, the closest first; undefined while nobody is looked for. */
  found?: Member[];
  /** The words `found` is for, in a form of their own. */
  query?: string;
};

/** Looks for members by what is typed, among those given. */
export const useNameSearch = (members: Member[]): NameSearch => {
  const [text, setText] = useState('');
  const [asked, setAsked] = useState('');
  const [result, search, reset] = useAsyncSearch(members, memberSearchStrings, ANYWHERE);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const type = useCallback(
    (next: string) => {
      setText(next);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => {
        setAsked(next);
        search(next);
      }, TYPED_MS);
    },
    [search]
  );
  const clear = useCallback(() => {
    clearTimeout(timer.current);
    setText('');
    setAsked('');
    reset();
  }, [reset]);

  // A long list answers a little later: until then the last result stays, in
  // the order of the words it is for.
  const [shownFor, setShownFor] = useState('');
  if (result && shownFor !== asked && answers(result.query, asked)) setShownFor(asked);
  const items = result?.items;
  const found = useMemo(() => items && closestFirst(shownFor, items), [items, shownFor]);

  return { text, type, clear, found, query: result?.query };
};
