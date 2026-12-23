import { useCallback, useState } from 'react';
import { useCommand } from '../../../backend/hooks';
import { useAlive } from '../../hooks/useAlive';
import { reasonOf } from '../../utils/reasonOf';

/** A join on its way until the account's rooms have the room, or why it failed. */
export type Joining = { problem?: string };

export type Joins = {
  of: (idOrAlias: string) => Joining | undefined;
  join: (idOrAlias: string, via: string[]) => void;
  /** Forgets a join, once the room is there. */
  done: (idOrAlias: string) => void;
};

/** The joins of the page, kept while other lists are looked at. */
export const useJoins = (): Joins => {
  const command = useCommand();
  const alive = useAlive();
  const [joins, setJoins] = useState<ReadonlyMap<string, Joining>>(new Map());
  const change = useCallback(
    (idOrAlias: string, joining: Joining | undefined) => {
      if (!alive()) return;
      setJoins((last) => {
        const next = new Map(last);
        if (joining) next.set(idOrAlias, joining);
        else next.delete(idOrAlias);
        return next;
      });
    },
    [alive]
  );
  const join = useCallback(
    (idOrAlias: string, via: string[]) => {
      change(idOrAlias, {});
      command('room.join', { idOrAlias, via }).catch((error) =>
        change(idOrAlias, { problem: reasonOf(error) })
      );
    },
    [command, change]
  );
  const done = useCallback((idOrAlias: string) => change(idOrAlias, undefined), [change]);
  return { of: (idOrAlias) => joins.get(idOrAlias), join, done };
};
