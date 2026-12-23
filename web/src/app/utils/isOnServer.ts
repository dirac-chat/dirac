/**
 * Whether a user's account is on a server: the whole name, its port included,
 * in any case. It asks nothing of the user's own name, which some homeservers
 * let be anything.
 */
export const isOnServer = (userId: string, server: string): boolean => {
  const colon = userId.indexOf(':');
  return colon !== -1 && userId.slice(colon + 1).toLowerCase() === server.toLowerCase();
};
