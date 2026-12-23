import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AccountSummary } from '../../../../backend/protocol.gen';
import { useBackend } from '../../../../backend/hooks';

/**
 * `order` with `account` moved to just above `before` (to the end when
 * `before` is absent); undefined when that moves nothing or names an
 * account that is not in it.
 */
export const movedOrder = (
  order: readonly string[],
  account: unknown,
  before: unknown
): string[] | undefined => {
  if (typeof account !== 'string' || !order.includes(account) || account === before) {
    return undefined;
  }
  const next = order.filter((entry) => entry !== account);
  const index = typeof before === 'string' ? next.indexOf(before) : next.length;
  if (index < 0) return undefined;
  next.splice(index, 0, account);
  if (next.every((entry, i) => entry === order[i])) return undefined;
  return next;
};

/** What the rail and the Reorder Accounts sheet say when a save failed. */
export const ORDER_NOT_SAVED = 'The new order could not be saved. Try again.';

export type AccountOrder = {
  /** The accounts in the order shown: a move shows at once. */
  accounts: AccountSummary[];
  /** Moves `account` to just above `before` (the end without it), and saves the order. */
  moveAccount: (account: unknown, before: unknown) => void;
  /** The last save failed: the order shown went back to the saved one. */
  failed: boolean;
};

/**
 * The device order of the signed-in accounts, as the rail and the Reorder
 * Accounts sheet show and change it. Saves go out one at a time; a move made
 * while one is on its way is saved after it, the newest order last, so no
 * move is lost and an older order never lands after a newer one.
 */
export const useAccountOrder = (saved: AccountSummary[]): AccountOrder => {
  const backend = useBackend();
  const [pending, setPending] = useState<string[]>();
  const [failed, setFailed] = useState(false);
  const accounts = useMemo(() => {
    if (!pending) return saved;
    const rank = new Map(pending.map((account, index) => [account, index]));
    return [...saved].sort(
      (a, b) => (rank.get(a.account) ?? pending.length) - (rank.get(b.account) ?? pending.length)
    );
  }, [pending, saved]);
  // The order the next move starts from: set by a move at once, before the
  // render that shows it, so two quick moves build on each other.
  const shownOrder = useRef<string[]>([]);
  useEffect(() => {
    shownOrder.current = accounts.map(({ account }) => account);
  }, [accounts]);
  const saving = useRef(false);
  const waiting = useRef<string[] | undefined>(undefined);

  const save = useCallback(() => {
    const next = waiting.current;
    if (!next || saving.current) return;
    waiting.current = undefined;
    saving.current = true;
    backend
      .request('accounts.reorder', { accounts: next })
      .then(() => {
        saving.current = false;
        if (waiting.current) {
          save();
          return;
        }
        // Give the accounts stream time to acknowledge the save. Another
        // window may already have superseded it.
        window.setTimeout(() => setPending((value) => (value === next ? undefined : value)), 2000);
      })
      .catch(() => {
        saving.current = false;
        waiting.current = undefined;
        shownOrder.current = saved.map(({ account }) => account);
        setPending(undefined);
        setFailed(true);
      });
  }, [backend, saved]);

  const moveAccount = useCallback(
    (account: unknown, before: unknown) => {
      const next = movedOrder(shownOrder.current, account, before);
      if (!next) return;
      shownOrder.current = next;
      waiting.current = next;
      setFailed(false);
      setPending(next);
      save();
    },
    [save]
  );

  const order = JSON.stringify(saved.map(({ account }) => account));
  useEffect(() => {
    if (
      pending &&
      !saving.current &&
      !waiting.current &&
      order === JSON.stringify(accounts.map(({ account }) => account))
    ) {
      setPending(undefined);
    }
  }, [accounts, order, pending]);

  return { accounts, moveAccount, failed };
};
