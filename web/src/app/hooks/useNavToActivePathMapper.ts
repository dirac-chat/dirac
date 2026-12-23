import { useEffect } from 'react';
import { useSetAtom } from 'jotai';
import { useLocation } from 'react-router-dom';
import { useNavToActivePathAtom } from '../state/hooks/navToActivePath';
import { joinPathComponent } from '../pages/pathUtils';
import { useAccount, useSignIn } from '../../backend/hooks';
import { setLastActivePath } from '../pages/lastActivePath';
import { searchWithoutAddAccount } from '../pages/auth/addAccountPath';
import { searchWithoutSettings } from '../features/preferences/address';

/**
 * Keeps the address as the place last open under `navId`. Not without one:
 * a list can lie behind a page that is not its own.
 */
export const useNavToActivePathMapper = (navId: string | undefined) => {
  const location = useLocation();
  const account = useAccount();
  const signIn = useSignIn();
  const setNavToActivePath = useSetAtom(useNavToActivePathAtom());

  useEffect(() => {
    if (navId === undefined) return;
    const { pathname, hash } = location;
    // Add Account and the settings over the page are not part of the place kept.
    const search = searchWithoutSettings(searchWithoutAddAccount(location.search));
    const path = { pathname, search, hash };
    setNavToActivePath({
      type: 'PUT',
      navId,
      path,
    });
    // Remember the most recent content location so the app can restore it
    // when it boots at the root path (e.g. after an Android restart).
    setLastActivePath(account, joinPathComponent(path), signIn);
  }, [account, signIn, location, setNavToActivePath, navId]);
};
