/** A removed account whose session the homeserver did not take the end of. */
export type SessionLeft = {
  account: string;
  userId?: string;
  /** The session can never be ended from this device (`Removed.neverReached`). */
  neverReached?: boolean;
};

/** What the user is told, once, about a removed account's open session. */
export const sessionLeftText = ({ userId, neverReached }: SessionLeft): string => {
  const who = userId ?? 'The account';
  if (neverReached) {
    return `${who} was removed from this device. Its homeserver does not use a secure connection, so this device cannot tell it that the session ended, and will not try again. The session may still be listed among the account's devices; sign it out from another session.`;
  }
  return `${who} was removed from this device, but its homeserver could not be told that the session ended. Until it is, the session may still be listed among the account's devices. Dirac tries again each time it starts; you can also sign the device out from another session.`;
};
