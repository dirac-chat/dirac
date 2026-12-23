import { useState } from 'react';
import { KeptRead, useKeptRead } from '../../../hooks/useKeptRead';

/**
 * A kept read of something that depends on `input`, read again whenever its
 * `revision` changes, one read after the other: what changes during a read is
 * taken up when that is over, all at once. So a burst of changes costs a read
 * or two and not one for each.
 */
export const useReadInTurn = <I extends { revision: string }, T>({
  view,
  input,
  enabled,
  keep,
  read,
}: {
  view: readonly unknown[];
  input: I;
  enabled?: boolean;
  keep?: number;
  read: (input: I) => Promise<T>;
}): KeptRead<T> => {
  const of = JSON.stringify(view);
  const [taken, setTaken] = useState({ of, input });
  const kept = useKeptRead({
    view,
    revision: taken.input.revision,
    enabled,
    keep,
    read: () => read(taken.input),
  });
  const behind = taken.of !== of || taken.input.revision !== input.revision;
  if (behind && (taken.of !== of || !kept.refreshing)) setTaken({ of, input });
  return behind ? { ...kept, current: false } : kept;
};
