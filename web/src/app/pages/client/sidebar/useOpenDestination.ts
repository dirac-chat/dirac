import { useCallback } from 'react';
import { useAtomCallback } from 'jotai/utils';
import { useAccount, useStreamItems } from '../../../../backend/hooks';
import { useGoTo } from '../../../hooks/useGoTo';
import { useRooms } from '../../../hooks/useRooms';
import { ScreenSize, useScreenSizeContext } from '../../../hooks/useScreenSize';
import { AccountPlace, destinationPath } from '../../../state/accountSwitch';
import { useNavToActivePathAtom } from '../../../state/hooks/navToActivePath';

/**
 * Opens a place of the open account where it was left, by the rule that a
 * switch to another account goes by.
 */
export const useOpenDestination = (): ((destination: AccountPlace) => void) => {
  const goTo = useGoTo();
  const rooms = useRooms();
  const spaces = useStreamItems('spaces', {}, useAccount());
  const mobile = useScreenSizeContext() === ScreenSize.Mobile;
  const savedPaths = useNavToActivePathAtom();
  const readSaved = useAtomCallback(useCallback((get) => get(savedPaths), [savedPaths]));
  return useCallback(
    (destination) => {
      const saved = readSaved();
      const savedPath = (navId: string) => saved.get(navId);
      goTo(destinationPath({ rooms, spaces, savedPath, mobile }, destination));
    },
    [goTo, rooms, spaces, mobile, readSaved]
  );
};
