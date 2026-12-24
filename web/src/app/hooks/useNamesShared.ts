import { useMemo } from 'react';
import { useAccount, useCommand } from '../../backend/hooks';
import type { UserRef } from '../../backend/protocol.gen';
import { useKeptRead } from './useKeptRead';

const NOBODY: ReadonlySet<string> = new Set();

/**
 * Whose name does not tell who they are, of people who are shown where no
 * member list says it (`Member.nameAmbiguous`): among themselves, and the
 * members this device knows of `roomId`. The backend compares them as it does
 * members, and asks no server.
 */
export const useNamesShared = (
  people: readonly Pick<UserRef, 'userId' | 'displayName'>[],
  roomId?: string
): ReadonlySet<string> => {
  const account = useAccount();
  const command = useCommand();
  const asked = people.map(({ userId, displayName }) => ({ userId, displayName }));
  const { data } = useKeptRead({
    view: ['names-shared', account, roomId ?? ''],
    revision: asked,
    read: () => command('user.namesShared', { roomId, people: asked }),
    enabled: asked.length > 0,
  });
  return useMemo(() => (data ? new Set(data) : NOBODY), [data]);
};
