import { useMatch } from 'react-router-dom';
import { getExplorePath, getHomePath } from '../../pages/pathUtils';

/** Whether a page beside Home's list is open: one of Home's, or Explore Rooms. */
export const useHomeSelected = (): boolean => {
  const home = useMatch({ path: getHomePath(), end: false });
  const explore = useMatch({ path: getExplorePath(), end: false });

  return home !== null || explore !== null;
};
