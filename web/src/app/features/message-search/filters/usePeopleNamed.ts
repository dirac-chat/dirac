import { useMemo } from 'react';
import { useQueries, useQueryClient } from '@tanstack/react-query';
import {
  useAccount,
  useCommand,
  useStreamItem,
  useStreamItemsOfMany,
} from '../../../../backend/hooks';
import { useSelectedRoom } from '../../../hooks/router/useSelectedRoom';
import { keptReadOptions } from '../../../hooks/useKeptRead';
import { userIdName } from '../../../hooks/useMembers';
import { useNamesShared } from '../../../hooks/useNamesShared';
import type { UserRef } from '../../../../backend/protocol.gen';
import type { SearchFilterValues } from '../filterValues';
import type { PeopleKind } from './usePickPeople';

const FRESH = 5 * 60_000;

/** Those the filters name, each by the filter that names them first. */
const peopleIn = (filters: SearchFilterValues): [string, PeopleKind][] => {
  const people = new Map<string, PeopleKind>();
  const add = (userId: string | undefined, kind: PeopleKind) => {
    if (userId && !people.has(userId)) people.set(userId, kind);
  };
  filters.senders?.forEach((userId) => add(userId, 'senders'));
  filters.mentionedUserIds?.forEach((userId) => add(userId, 'mentioned'));
  filters.reactions?.predicates.forEach(({ sender }) => add(sender, 'reactionSenders'));
  return [...people];
};

/** People the search knows by such names, on this device: to tell those named from. */
export const useCalledAlike = (
  named: readonly { kind: PeopleKind; name: string }[],
  scope: string[]
): UserRef[] => {
  const account = useAccount();
  const command = useCommand();
  const client = useQueryClient();
  const answers = useQueries({
    queries: named.map(({ kind, name }) =>
      keptReadOptions(client, {
        view: ['search.alike', account, kind, name, scope],
        read: async () => {
          const asked = { kind, rooms: scope, query: name, limit: 20 };
          return (await command('search.suggest', asked)).people ?? [];
        },
        enabled: scope.length > 0,
        fresh: FRESH,
      })
    ),
  });
  return answers.flatMap(({ data }) => data ?? []);
};

/**
 * Names and pictures of the people the filters name: as the room beside
 * knows them, else as this device does from the rooms searched.
 */
export const usePeopleNamed = (filters: SearchFilterValues, scope: string[]) => {
  const account = useAccount();
  const command = useCommand();
  const client = useQueryClient();
  const own = useStreamItem('accounts', {}, undefined, account);
  const people = peopleIn(filters);
  const beside = useSelectedRoom();
  // Without a room beside, or anyone to name, no members are asked for.
  const [members] = useStreamItemsOfMany(
    'members',
    beside && people.length > 0 ? [{ roomId: beside }] : [],
    account
  );
  const byId = useMemo(() => new Map(members?.map((one) => [one.userId, one])), [members]);
  const answers = useQueries({
    queries: people.map(([userId, kind]) =>
      keptReadOptions(client, {
        view: ['search.person', account, kind, userId],
        read: async () => {
          const asked = { kind, rooms: scope, query: userId, limit: 10 };
          const answer = await command('search.suggest', asked);
          return answer.people?.find((one) => one.userId === userId) ?? { userId };
        },
        enabled: !byId.has(userId) && scope.length > 0,
        fresh: FRESH,
      })
    ),
  });
  const named = (userId: string) => {
    const found = answers[people.findIndex(([one]) => one === userId)]?.data;
    const known = byId.get(userId) ?? found ?? (userId === account ? own : undefined);
    return {
      userId,
      name: known?.displayName || found?.displayName || userIdName(userId),
      avatarUrl: known?.avatarUrl,
    };
  };
  const all = people.map(([userId]) => named(userId));
  const alike = useCalledAlike(
    people.map(([, kind], at) => ({ kind, name: all[at].name })),
    scope
  );
  const shared = useNamesShared(
    [...alike, ...all.map(({ userId, name }) => ({ userId, displayName: name }))],
    beside
  );
  /** `shared`: the name does not tell who it is. */
  return (userId: string) => ({ ...named(userId), shared: shared.has(userId) });
};
