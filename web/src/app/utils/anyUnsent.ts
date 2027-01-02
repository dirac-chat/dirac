import type { BackendClient } from '../../backend/client';

/** Nobody waits longer than this to log out. */
const ANSWERED_MS = 300;

/**
 * Whether messages, attachments or edits of the account are still to be sent,
 * and would be lost with it. No where that is not known at once: an account
 * that cannot be opened answers late or never.
 */
export const anyUnsent = (
  client: Pick<BackendClient, 'request'>,
  account: string,
  signIn: string | undefined
): Promise<boolean> =>
  new Promise((resolve) => {
    setTimeout(() => resolve(false), ANSWERED_MS);
    client
      .request('session.anyUnsent', {}, account, { signIn })
      .then(resolve, () => resolve(false));
  });
