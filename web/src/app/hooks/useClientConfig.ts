import { createContext, useContext } from 'react';

export type HashRouterConfig = {
  enabled?: boolean;
  basename?: string;
};

/** What `config.json` may say. Its hosts write these names: `web/README.md`. */
export type ClientConfig = {
  displayName?: string;
  /** A place in `homeserverList`, from 0. */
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

const Configuration = createContext<ClientConfig | null>(null);

export const ClientConfigProvider = Configuration.Provider;

/** The configuration, or null on the pages shown before there is one. */
export const useOptionalClientConfig = (): ClientConfig | null => useContext(Configuration);

export const useClientConfig = (): ClientConfig => {
  const config = useOptionalClientConfig();
  if (!config) throw new Error('The client configuration is not loaded');
  return config;
};

export const clientDisplayName = (config: ClientConfig | null): string =>
  config?.displayName || 'Dirac';

/** The homeserver the sign-in begins with. */
export const clientDefaultServer = ({ homeserverList, defaultHomeserver }: ClientConfig): string =>
  homeserverList?.[defaultHomeserver ?? 0] ?? 'matrix.org';

export const clientListedServer = ({ homeserverList }: ClientConfig, server: string): boolean => {
  const wanted = server.toLowerCase();
  return homeserverList?.some((listed) => listed.toLowerCase() === wanted) ?? false;
};

export const clientAllowedServer = (config: ClientConfig, server: string): boolean =>
  config.allowCustomHomeservers === true || clientListedServer(config, server);
