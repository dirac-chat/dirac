import { createContext, useContext } from 'react';

export type HashRouterConfig = {
  enabled?: boolean;
  basename?: string;
};

export type ClientConfig = {
  displayName?: string;
  defaultHomeserver?: number;
  homeserverList?: string[];
  allowCustomHomeservers?: boolean;

  featuredCommunities?: {
    openAsDefault?: boolean;
    spaces?: string[];
    rooms?: string[];
    servers?: string[];
  };

  hashRouter?: HashRouterConfig;
};

const ClientConfigContext = createContext<ClientConfig | null>(null);

export const ClientConfigProvider = ClientConfigContext.Provider;

export function useOptionalClientConfig(): ClientConfig | null {
  return useContext(ClientConfigContext);
}

export function useClientConfig(): ClientConfig {
  const config = useContext(ClientConfigContext);
  if (!config) throw new Error('Client config are not provided!');
  return config;
}

export const clientDisplayName = (clientConfig: ClientConfig): string =>
  clientConfig.displayName ?? 'Dirac';

export const clientDefaultServer = (clientConfig: ClientConfig): string =>
  clientConfig.homeserverList?.[clientConfig.defaultHomeserver ?? 0] ?? 'matrix.org';

/** Whether the app offers the server by its name, however either is written: capitals tell none apart. */
export const clientListedServer = ({ homeserverList }: ClientConfig, server: string): boolean =>
  homeserverList?.some((listed) => listed.toLowerCase() === server.toLowerCase()) === true;

export const clientAllowedServer = (clientConfig: ClientConfig, server: string): boolean =>
  clientConfig.allowCustomHomeservers === true || clientListedServer(clientConfig, server);
