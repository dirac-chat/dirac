import type { SendFailure } from '../../../backend/protocol.gen';
import { useCommand } from '../../../backend/hooks';
import { useDoing } from '../person-card/useDoing';
import { listed, useCalled, useReplacedPeople } from './useReplaced';

const NOBODY: string[] = [];

/**
 * What a message says that is held for somebody's identity, and Send Anyway:
 * the user gives up the verification of everybody it names, and every message
 * held for them goes. It names those it waits for by now: others than when it
 * was held, where one was verified again meanwhile or another was replaced.
 */
export const useHeld = (roomId: string, reason: SendFailure | undefined) => {
  const command = useCommand();
  const { busy, problem, run } = useDoing();
  const held = reason?.t === 'identityReplaced' ? reason.userIds : NOBODY;
  const now = useReplacedPeople(roomId);
  const userIds = held.length > 0 && now && now.length > 0 ? now : held;
  const names = useCalled(roomId, userIds);
  if (held.length === 0) return undefined;
  return {
    /** Whose verification Send Anyway gives up. */
    userIds,
    text:
      names.length === 1
        ? `Not sent. Dirac will send this once you verify ${names[0]}’s new identity. Send Anyway sends it now and marks them as unverified in every room. It may also share other pending messages, room history and call keys.`
        : `Not sent. Dirac will send this once you verify the new identities of ${listed(
            names
          )}. Send Anyway sends it now and marks them all as unverified in every room. It may also share other pending messages, room history and call keys.`,
    problem,
    busy,
    sendAnyway: () => run(() => command('user.giveUpVerification', { userIds })),
  };
};
