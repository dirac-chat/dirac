import { useMatch } from 'react-router-dom';
import {
  getExplorePath,
  getHomeJoinPath,
  getHomeNewChatPath,
  getHomePath,
  getHomeSearchPath,
} from '../../pages/pathUtils';

/** Whether Home is open: one of its own pages, or Explore Rooms, which its list leads to. */
export const useHomeSelected = (): boolean => {
  const homeMatch = useMatch({
    path: getHomePath(),
    caseSensitive: true,
    end: false,
  });
  const exploreMatch = useMatch({ path: getExplorePath(), caseSensitive: true, end: false });

  return !!homeMatch || !!exploreMatch;
};

export const useHomeJoinSelected = (): boolean => {
  const match = useMatch({
    path: getHomeJoinPath(),
    caseSensitive: true,
    end: false,
  });

  return !!match;
};

export const useHomeSearchSelected = (): boolean => {
  const match = useMatch({
    path: getHomeSearchPath(),
    caseSensitive: true,
    end: false,
  });

  return !!match;
};

export const useHomeNewChatSelected = (): boolean => {
  const match = useMatch({
    path: getHomeNewChatPath(),
    caseSensitive: true,
    end: false,
  });

  return !!match;
};
