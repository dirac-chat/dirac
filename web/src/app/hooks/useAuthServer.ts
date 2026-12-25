import { createContext, useContext } from 'react';

const ServerContext = createContext<string | undefined>(undefined);
const LookupContext = createContext(0);
const PendingContext = createContext(false);

export const AuthServerProvider = ServerContext.Provider;

/** The homeserver the sign-in page around this is for, by the name it was picked as. */
export const useAuthServer = (): string => {
  const server = useContext(ServerContext);
  if (server === undefined) throw new Error('No homeserver is provided for this sign-in page');
  return server;
};

export const ServerLookupProvider = LookupContext.Provider;

/** Counts up when the homeserver that is picked already is to be looked up again. */
export const useServerLookup = (): number => useContext(LookupContext);

export const ServerPendingProvider = PendingContext.Provider;

/**
 * Whether the homeserver that the page shows is not found (yet): nothing may
 * be sent then, as it would go to another one than the user sees.
 */
export const useServerPending = (): boolean => useContext(PendingContext);
