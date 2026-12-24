import { useCallback, useEffect } from 'react';
import { atom, useAtomValue, useSetAtom } from 'jotai';
import { useAccount, useCommand, useStreamValue } from '../../../backend/hooks';
import { memberNameWithId, useMembersOf } from '../../hooks/useMembers';
import { hasCamera } from '../verification/qr';

const NOBODY: string[] = [];

/** What a new identity can mean: which it is, only the two can find out. */
export const WHY = 'They may have reset encryption, or someone else may be signed in.';

/**
 * Those in an encrypted room whom the user verified by hand and whose
 * identity was replaced since: until each is verified again, or the user
 * gives their verification up, nothing encrypted goes to the room. Undefined
 * until it is known.
 */
export const useReplacedPeople = (roomId: string): string[] | undefined =>
  useStreamValue('replacedPeople', { roomId }, useAccount());

/** What these people are called in the room, as a sentence has it. */
export const useCalled = (roomId: string, userIds: string[] = NOBODY): string[] => {
  const memberOf = useMembersOf(roomId, userIds);
  return userIds.map((userId) => memberNameWithId(memberOf(userId), userId));
};

/** Several names in a sentence. */
export const listed = (names: string[]): string =>
  names.length < 2
    ? names.join()
    : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;

/** Asks somebody to verify each other again: the verification's own dialog follows. */
export const useVerifyAgain = () => {
  const command = useCommand();
  return useCallback(
    async (userId: string) =>
      command('verification.requestUser', { userId, canScan: await hasCamera() }),
    [command]
  );
};

/** Whose line was put away, by account and room, until the next start. */
const putAwayAtom = atom<Record<string, string[]>>({});

/** Whom the line above the message box names, and the way to put it away. */
export const useLineOf = (roomId: string): { userId?: string; putAway: () => void } => {
  const key = `${useAccount()} ${roomId}`;
  const known = useReplacedPeople(roomId);
  const replaced = known ?? NOBODY;
  const away = useAtomValue(putAwayAtom)[key] ?? NOBODY;
  const setAway = useSetAtom(putAwayAtom);
  // Whoever is verified again, and replaced once more, is named anew.
  useEffect(() => {
    if (known && away.some((userId) => !known.includes(userId))) {
      setAway((all) => ({ ...all, [key]: away.filter((userId) => known.includes(userId)) }));
    }
  }, [known, away, key, setAway]);
  const userId = replaced.find((one) => !away.includes(one));
  return {
    userId,
    putAway: () => {
      if (userId) setAway((all) => ({ ...all, [key]: [...away, userId] }));
    },
  };
};
