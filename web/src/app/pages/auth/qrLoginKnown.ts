import { QrLoginSupport } from '../../../backend/protocol.gen';

/** How long what a homeserver said is taken as still so. */
const KNOWN_FOR = 10 * 60 * 1000;

const known = new Map<string, { support: QrLoginSupport; at: number }>();

/**
 * Keeps that `server` offers the sign-in with a QR code, so that looking it
 * up again soon (the login page or Add Account opened once more) need not
 * ask: Continuwuity counts that question as it does a login, and refuses
 * logins once there were too many. One that offers none, or could not say,
 * is asked again.
 */
export const rememberQrLogin = (
  server: string,
  support: QrLoginSupport | undefined,
  now: number
): void => {
  if (support) known.set(server, { support, at: now });
};

/** What `server` said it offers, where that was not long before `now`. */
export const knownQrLogin = (server: string, now: number): QrLoginSupport | undefined => {
  const kept = known.get(server);
  if (kept && now - kept.at < KNOWN_FOR && now >= kept.at) return kept.support;
  known.delete(server);
  return undefined;
};
