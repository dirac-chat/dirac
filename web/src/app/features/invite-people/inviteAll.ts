import { BackendError } from '../../../backend/client';
import { ErrorCode } from '../../cs-errorcode';

/** What a homeserver that names no time is given before it is asked again. */
const PAUSE_MS = 5000;

/** What became of one invitation: why it failed, or nothing. */
export type Outcome = { userId: string; problem?: string };

/**
 * Sends the invitations one after the other. Where the homeserver wants it
 * slower it is waited for as long as it says, and the same one goes again;
 * any other failure is that person's alone.
 */
export const inviteAll = async (
  userIds: readonly string[],
  send: (userId: string) => Promise<unknown>,
  told: (outcome: Outcome) => void,
  wait: (ms: number) => Promise<void>
): Promise<void> => {
  const invite = async (userId: string): Promise<Outcome> => {
    try {
      await send(userId);
      return { userId };
    } catch (error) {
      if (error instanceof BackendError && error.errcode === ErrorCode.M_LIMIT_EXCEEDED) {
        await wait(error.matrix?.retryAfterMs ?? PAUSE_MS);
        return invite(userId);
      }
      return { userId, problem: error instanceof Error ? error.message : String(error) };
    }
  };
  await userIds.reduce(
    (before, userId) => before.then(async () => told(await invite(userId))),
    Promise.resolve()
  );
};
