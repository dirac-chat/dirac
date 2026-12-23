import { useEffect, useMemo, useRef, useState } from 'react';
import { useAccount, useStreamStatus, useStreamValuesOfMany } from '../../../../backend/hooks';
import { useRoomList } from '../../../hooks/useRooms';
import { testBadWords } from '../../../plugins/bad-words';
import { FiledInvites, SenderRooms, fileInvites, withLastLooked } from './inviteFiling';
import {
  Filed,
  Invitation,
  NOBODY,
  groupsOf,
  invitationsIn,
  keepGroups,
  sameFiled,
  saysBadWords,
} from './invitations';

/** Which of the account's rooms each sender is in: one stream for each of them. */
const useSenderRooms = (invitations: readonly Invitation[]): ReadonlyMap<string, SenderRooms> => {
  const account = useAccount();
  const senderIds = useMemo(
    () =>
      Array.from(new Set(invitations.map(({ senderId }) => senderId)))
        .filter((senderId) => senderId !== NOBODY)
        .sort(),
    [invitations]
  );
  const answers = useStreamValuesOfMany(
    'userRooms',
    useMemo(() => senderIds.map((userId) => ({ userId })), [senderIds]),
    account
  );
  const last = useRef<ReadonlyMap<string, SenderRooms>>(new Map());
  const senders = useMemo(() => {
    const looked = new Map(
      senderIds.flatMap((senderId, index) => {
        const answer = answers[index];
        return answer ? [[senderId, answer] as const] : [];
      })
    );
    return withLastLooked(looked, last.current, senderIds);
  }, [senderIds, answers]);
  useEffect(() => {
    last.current = senders;
  }, [senders]);
  return senders;
};

const useInvitationList = () => {
  const rooms = useRoomList();
  return useMemo(() => invitationsIn(rooms), [rooms]);
};

/**
 * Looks up who sent the invitations before their page opens, so that it can
 * file them at once.
 */
export function WarmInviteSenders() {
  useSenderRooms(useInvitationList());
  return null;
}

const NOT_FILED: Filed = new Map();

/** The account's invitations in their groups; `known` stays undefined until the rooms are. */
export const useInvitations = (): FiledInvites<Invitation> & { ready: boolean } => {
  const account = useAccount();
  const invitations = useInvitationList();
  const senders = useSenderRooms(invitations);
  const ready = useStreamStatus('rooms', {}, account) === 'ready';
  const [before, setBefore] = useState(NOT_FILED);
  const filed = useMemo(
    () =>
      keepGroups(
        fileInvites(
          invitations,
          senders,
          (invitation) => saysBadWords(invitation, testBadWords),
          NOBODY
        ),
        before
      ),
    [invitations, senders, before]
  );
  const groups = groupsOf(filed);
  if (!sameFiled(groups, before)) setBefore(groups);
  return { ...filed, ready };
};
