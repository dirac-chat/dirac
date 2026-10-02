import { createContext, useContext } from 'react';
import { ServerInfo } from '../../backend/protocol.gen';

/** A homeserver the backend has looked up, and the pending account it did so on. */
export type DiscoveredServer = {
  /** The server name as the user gave it. */
  server: string;
  info: ServerInfo;
  /** The pending account key the `auth.*` commands run on. */
  account: string;
};

const ServerInfoContext = createContext<DiscoveredServer | null>(null);

export const ServerInfoProvider = ServerInfoContext.Provider;

export const useServerInfo = (): DiscoveredServer => {
  const discovered = useContext(ServerInfoContext);
  if (!discovered) throw new Error('Server info is not provided!');
  return discovered;
};
