import type { BackendError } from '../../../backend/protocol.gen';

/**
 * What the banner says when the backend found why the homeserver cannot be
 * reached (`unreachable`): a refused certificate, or cleartext refused. The
 * sync keeps trying, but trying again alone will not fix these. A Wi-Fi that
 * wants a sign-in first (a plane's, a hotel's) answers for every address with
 * a certificate of its own, which is refused as well.
 */
export const unreachableText = ({ code, message }: Pick<BackendError, 'code' | 'message'>) => {
  const why = message.replace(/\.$/, '');
  const text = `Can't connect: ${why.charAt(0).toLowerCase()}${why.slice(1)}.`;
  return code === 'certificate'
    ? `${text} If this Wi-Fi network requires sign-in, sign in first. Dirac will reconnect automatically.`
    : text;
};
