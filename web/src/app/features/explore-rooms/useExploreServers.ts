import { useCallback } from 'react';
import { useSetting } from '../../state/preferences';

export type ExploreServers = {
  servers: readonly string[];
  add: (server: string) => void;
  remove: (server: string) => void;
};

/**
 * The servers the user added to Explore Rooms, in the order they were added:
 * the same in all their accounts, kept with the settings.
 */
export const useExploreServers = (): ExploreServers => {
  const [servers, setServers] = useSetting('exploreServers');
  const add = useCallback(
    (server: string) => setServers((now) => (now.includes(server) ? now : [...now, server])),
    [setServers]
  );
  const remove = useCallback(
    (server: string) => setServers((now) => now.filter((one) => one !== server)),
    [setServers]
  );
  return { servers, add, remove };
};
