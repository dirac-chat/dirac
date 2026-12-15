/** A removed account whose session the homeserver did not take the end of. */
export type SessionLeft = {
  account: string;
  userId?: string;
  /** The session can never be ended from this device (`Removed.neverReached`). */
  neverReached?: boolean;
  /**
   * The homeserver ended the session, and Dirac signed it out of this
   * device on its own.
   */
  ended?: boolean;
  /**
   * The user asked the homeserver to delete the account: `confirmed` when
   * it answered that it did, `unconfirmed` when its answer was lost and it
   * ended the session.
   */
  deleted?: 'confirmed' | 'unconfirmed';
};

/** What the user is told, once, about a removed account's open session. */
export const sessionLeftText = ({ userId, neverReached, ended, deleted }: SessionLeft): string => {
  const who = userId ?? 'The account';
  if (deleted === 'confirmed') {
    return `${who} was deleted by its homeserver and removed from this device.`;
  }
  if (deleted === 'unconfirmed') {
    return `${who} was removed from this device. Dirac does not know whether its homeserver deleted it; if the account still exists, you can log in to it again.`;
  }
  if (ended) {
    return `The session of ${
      userId ?? 'an account'
    } was ended on its homeserver, so it was signed out of this device. Log in again to continue.`;
  }
  if (neverReached) {
    return `${who} was removed from this device. Its homeserver does not use a secure connection, so this device cannot tell it that the session ended, and will not try again. The session may still be listed among the account's devices; sign it out from another session.`;
  }
  return `${who} was removed from this device, but its homeserver could not be told that the session ended. Until it is, the session may still be listed among the account's devices. Dirac tries again each time it starts; you can also sign the device out from another session.`;
};

/** The notice's title. */
export const sessionLeftTitle = ({ ended, deleted }: SessionLeft): string => {
  if (deleted === 'confirmed') return 'Account Deleted';
  if (deleted === 'unconfirmed') return 'Account Removed';
  return ended ? 'Signed Out' : 'Session Still Open';
};

const listeners = new Set<(left: SessionLeft) => void>();
/** Told before anyone listened (at the start): handed to the first listener. */
let waiting: SessionLeft[] = [];

/** Hears of each removal whose session may remain on the homeserver. */
export const onSessionLeft = (listener: (left: SessionLeft) => void): (() => void) => {
  listeners.add(listener);
  const told = waiting;
  waiting = [];
  told.forEach((left) => listener(left));
  return () => {
    listeners.delete(listener);
  };
};

/** Tells the listeners of `left`, or the first one to come. */
export const announceSessionLeft = (left: SessionLeft): void => {
  if (listeners.size === 0) waiting.push(left);
  else listeners.forEach((listener) => listener(left));
};
