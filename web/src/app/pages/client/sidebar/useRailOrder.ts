import { useCallback, useContext, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ArrangedPlace } from '../../../../backend/protocol.gen';
import { ReadFailuresContext } from '../../../features/room/NoticeToasts';
import { useArrangeSpaces } from '../../../hooks/useArrangeSpaces';
import { SidebarItems, useSidebarItems } from '../../../hooks/useSidebarItems';
import { ORDER_NOT_SAVED } from './accountOrder';
import { arranged, sameItems } from './arrangeItems';

export const NOT_REMOVED = 'The space could not be removed from the sidebar. Try again.';

type Move = {
  id: string;
  to: ArrangedPlace;
  /** What the account had when the move was taken; the next it has holds the move. */
  takenAt?: SidebarItems;
};

/**
 * What stands on the open account's rail, and moving it. A move shows at once,
 * made to whatever arrangement the account has meanwhile, until that holds it.
 */
export const useRailOrder = (orphanSpaces: string[]) => {
  const [had] = useSidebarItems(orphanSpaces);
  const arrange = useArrangeSpaces(orphanSpaces);
  const report = useContext(ReadFailuresContext);
  const [moves, setMoves] = useState<readonly Move[]>([]);
  const items = useMemo(
    () => moves.reduce((now, { id, to }) => arranged(now, id, to), had),
    [had, moves]
  );
  const latest = useRef({ had, items });
  latest.current = { had, items };

  useLayoutEffect(() => {
    const waiting = moves.filter(
      ({ id, to, takenAt }) =>
        !takenAt || (sameItems(takenAt, had) && !sameItems(arranged(had, id, to), had))
    );
    if (waiting.length < moves.length) setMoves(waiting);
  }, [had, moves]);

  const move = useCallback(
    (id: string, to: ArrangedPlace) => {
      const next = arranged(latest.current.items, id, to);
      if (sameItems(next, latest.current.items)) return;
      // Two quick moves build on each other.
      latest.current.items = next;
      const made: Move = { id, to };
      setMoves((all) => [...all, made]);
      report('space order');
      arrange(id, to).then((taken) => {
        if (!taken)
          report('space order', { message: to.t === 'out' ? NOT_REMOVED : ORDER_NOT_SAVED });
        setMoves((all) =>
          all.flatMap((one) => {
            if (one !== made) return [one];
            return taken ? [{ ...one, takenAt: latest.current.had }] : [];
          })
        );
      });
    },
    [arrange, report]
  );
  return { items, move };
};
