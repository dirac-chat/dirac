import { useCallback } from 'react';
import { useAtomCallback } from 'jotai/utils';
import { createPath, useLocation, useNavigate } from 'react-router-dom';
import { useAccount, useStreamItems } from '../../../../backend/hooks';
import { useRooms } from '../../../hooks/useRooms';
import { ScreenSize, useScreenSizeContext } from '../../../hooks/useScreenSize';
import { AccountDestination, destinationPath, samePath } from '../../../state/accountSwitch';
import { useNavToActivePathAtom } from '../../../state/hooks/navToActivePath';

/**
 * Opens a place of the open account where it was left, by the rule that a
 * switch to another account goes by.
 */
export const useOpenDestination = (): ((destination: AccountDestination) => void) => {
  const navigate = useNavigate();
  const location = useLocation();
  const rooms = useRooms();
  const spaces = useStreamItems('spaces', {}, useAccount());
  const mobile = useScreenSizeContext() === ScreenSize.Mobile;
  const savedPaths = useNavToActivePathAtom();
  const readSaved = useAtomCallback(useCallback((get) => get(savedPaths), [savedPaths]));
  return useCallback(
    (destination) => {
      const saved = readSaved();
      const savedPath = (navId: string) => saved.get(navId);
      const path = destinationPath({ rooms, spaces, savedPath, mobile }, destination);
      // The place that is open already is not a step Back returns to.
      navigate(path, { replace: samePath(path, createPath(location)) });
    },
    [navigate, location, rooms, spaces, mobile, readSaved]
  );
};
