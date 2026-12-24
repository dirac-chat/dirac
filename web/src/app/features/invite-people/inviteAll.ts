import { BackendError } from '../../../backend/client';
import { ErrorCode } from '../../cs-errorcode';
import { waitInWords } from '../../utils/common';

/** What a homeserver that names no time is given before it is asked again. */
const PAUSE_MS = 5000;
/** The shortest pause, whatever the homeserver says. */
const LEAST_MS = 1000;
/** How long is waited in all while nobody can be invited; then it is said instead. */
const PATIENCE_MS = 60_000;

/** What became of one invitation: why it failed, or nothing. */
export type Outcome = { userId: string; problem?: string };

const reasonOf = (error: unknown): string => {
  if (error instanceof BackendError && error.errcode === ErrorCode.M_LIMIT_EXCEEDED) {
    const wait = error.matrix?.retryAfterMs;
    const when = wait ? `in ${waitInWords(wait)}` : 'later';
    return `Too many invitations in a short time. Try again ${when}.`;
  }
  return error instanceof Error ? error.message : String(error);
};

/** A homeserver's reason as a sentence, to stand before another one. */
const asSentence = (reason: string): string => (/[.!?…]$/.test(reason) ? reason : `${reason}.`);

/** Who of those was not invited to the room, and why, in one sentence and the reasons. */
export const notInvited = (
  failed: readonly Outcome[],
  nameOf: (userId: string) => string,
  room?: string
): string => {
  const names = failed.map(({ userId }) => nameOf(userId));
  const last = names.pop();
  const who = names.length > 0 ? `${names.join(', ')} and ${last} were` : `${last} was`;
  const why = [...new Set(failed.map(({ problem = '' }) => asSentence(problem.trim())))].join(' ');
  return `${who} not invited${room ? ` to ${room}` : ''}. ${why}`;
};

/**
 * Sends the invitations one after the other. Where the homeserver wants it
 * slower it is waited for as long as it says, longer each time it says so
 * again, and the same one goes again. With no patience left those that follow
 * are tried once each, as a limit can be one person's alone. Any other
 * failure is that person's too.
 */
export const inviteAll = async (
  userIds: readonly string[],
  send: (userId: string) => Promise<unknown>,
  told: (outcome: Outcome) => void,
  wait: (ms: number) => Promise<void>
): Promise<void> => {
  let waited = 0;
  const invite = async (userId: string): Promise<Outcome> => {
    try {
      await send(userId);
      waited = 0;
      return { userId };
    } catch (error) {
      if (error instanceof BackendError && error.errcode === ErrorCode.M_LIMIT_EXCEEDED) {
        const pause = Math.max(error.matrix?.retryAfterMs ?? PAUSE_MS, LEAST_MS, waited);
        if (waited + pause <= PATIENCE_MS) {
          await wait(pause);
          waited += pause;
          return invite(userId);
        }
      }
      return { userId, problem: reasonOf(error) };
    }
  };
  await userIds.reduce(
    (before, userId) => before.then(async () => told(await invite(userId))),
    Promise.resolve()
  );
};
