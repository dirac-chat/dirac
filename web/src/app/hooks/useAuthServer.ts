import { createContext, useContext } from 'react';

const AuthServerContext = createContext<string | null>(null);

export const AuthServerProvider = AuthServerContext.Provider;

export const useAuthServer = (): string => {
  const server = useContext(AuthServerContext);
  if (server === null) {
    throw new Error('Auth server is not provided!');
  }

  return server;
};

const ServerLookupContext = createContext(0);
export const ServerLookupProvider = ServerLookupContext.Provider;
export const useServerLookup = () => useContext(ServerLookupContext);

/**
 * Whether the page is not yet on the address the homeserver field shows:
 * the field was edited, or that address is still being looked up or could
 * not be. While it is, nothing below may sign in, since it would sign in to
 * a server the user no longer sees.
 */
const ServerPendingContext = createContext(false);
export const ServerPendingProvider = ServerPendingContext.Provider;
export const useServerPending = () => useContext(ServerPendingContext);
