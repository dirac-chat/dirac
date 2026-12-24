import { useEffect } from 'react';
import { useSetAtom } from 'jotai';
import { createPath, useLocation } from 'react-router-dom';
import { useAccount, useSignIn } from '../../backend/hooks';
import { searchWithoutSettings } from '../features/preferences/address';
import { searchWithoutAddAccount } from '../pages/auth/addAccountPath';
import { setLastActivePath } from '../pages/lastActivePath';
import { useNavToActivePathAtom } from '../state/hooks/navToActivePath';

/**
 * Keeps the page that is open, without what lies over it (the settings, Add
 * Account): as the one the app starts on, and as the one the list `navId` is
 * opened at again. A page that is of no list, where the list is only a guest,
 * is kept as neither.
 */
export const useRememberPlace = (navId: string | undefined): void => {
  const account = useAccount();
  const signIn = useSignIn();
  const setPlace = useSetAtom(useNavToActivePathAtom());
  const { pathname, search, hash } = useLocation();

  useEffect(() => {
    if (!account || navId === undefined) return;
    const own = searchWithoutSettings(searchWithoutAddAccount(search));
    const path = { pathname, search: own, hash };
    try {
      setPlace({ type: 'PUT', navId, path });
      setLastActivePath(account, createPath(path), signIn);
    } catch {
      // The storage is full: the page is only not found again after a restart.
    }
  }, [account, signIn, navId, pathname, search, hash, setPlace]);
};
