import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import { useCommand, useSignIn, useStreamValue } from '../../backend/hooks';
import type { JsonValue } from '../../backend/protocol.gen';
import { AccountDataEvent } from '../../types/matrix/accountData';
import { pinnedSpaceIds, railPinsIo, railPinsOf, withPinChanges } from '../state/railPins';

const PINS = { type: AccountDataEvent.DiracPinnedSpaces, afterSync: true } as const;

/** The spaces of the current account pinned to its group on the rail, on every device. */
export const useRailPins = (account: string) => {
  const command = useCommand();
  const signIn = useSignIn();
  const pinsOf = useMemo(() => railPinsOf(account, signIn), [account, signIn]);
  const io = useMemo(
    () =>
      railPinsIo(
        {
          raw: (method, path) => command('raw.request', { method, path }),
          setAccountData: (type, content) =>
            command('account.setData', { type, content: content as JsonValue }),
        },
        account
      ),
    [command, account]
  );
  // `undefined` until it is read, then `null` while the account has none. Read
  // after the first sync: the stores do not have a pin set just before the page
  // closed yet, which `lastSeen` has.
  const content = useStreamValue('accountData', PINS, account);
  const changes = useSyncExternalStore(pinsOf.subscribe, pinsOf.getChanges);
  const pins = useMemo<ReadonlySet<string>>(
    () =>
      withPinChanges(content === undefined ? pinsOf.lastSeen() : pinnedSpaceIds(content), changes),
    [pinsOf, content, changes]
  );

  useEffect(() => {
    if (content !== undefined) pinsOf.settle(pinnedSpaceIds(content));
  }, [pinsOf, content]);

  useEffect(() => {
    const send = () => {
      pinsOf.send(io);
    };
    send();
    window.addEventListener('online', send);
    return () => {
      window.removeEventListener('online', send);
      pinsOf.stop();
    };
  }, [pinsOf, io]);

  const togglePin = useCallback(
    (spaceId: string) => {
      pinsOf.set(spaceId, !pins.has(spaceId), io);
    },
    [pinsOf, pins, io]
  );
  return { pins, togglePin };
};
