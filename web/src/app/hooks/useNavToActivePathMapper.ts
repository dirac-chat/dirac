import { useEffect } from 'react';
import { useSetAtom } from 'jotai';
import { useLocation } from 'react-router-dom';
import { useNavToActivePathAtom } from '../state/hooks/navToActivePath';
import { joinPathComponent } from '../pages/pathUtils';
import { setLastActivePath } from '../pages/lastActivePath';

export const useNavToActivePathMapper = (navId: string) => {
  const location = useLocation();
  const setNavToActivePath = useSetAtom(useNavToActivePathAtom());

  useEffect(() => {
    const { pathname, search, hash } = location;
    const path = { pathname, search, hash };
    setNavToActivePath({
      type: 'PUT',
      navId,
      path,
    });
    // Remember the most recent content location so the app can restore it
    // when it boots at the root path (e.g. after an Android restart).
    setLastActivePath(joinPathComponent(path));
  }, [location, setNavToActivePath, navId]);
};
