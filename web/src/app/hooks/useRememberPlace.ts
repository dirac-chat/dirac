import { useEffect } from 'react';
import { useSetAtom } from 'jotai';
import { createPath, useLocation } from 'react-router-dom';
import { useAccount, useSignIn } from '../../backend/hooks';
import { searchWithoutSettings } from '../features/preferences/address';
import { setLastActivePath } from '../pages/lastActivePath';
import { useNavToActivePathAtom } from '../state/hooks/navToActivePath';

/**
 * Keeps the page that is open, without settings that lie over it: as the one
 * the app starts on, and as the one the list `navId` is opened at again, where
 * the page is one of that list.
 */
export const useRememberPlace = (navId: string | undefined): void => {
  const account = useAccount();
  const signIn = useSignIn();
  const setPlace = useSetAtom(useNavToActivePathAtom());
  const { pathname, search, hash } = useLocation();

  useEffect(() => {
    if (!account) return;
    const path = { pathname, search: searchWithoutSettings(search), hash };
    try {
      if (navId) setPlace({ type: 'PUT', navId, path });
      setLastActivePath(account, createPath(path), signIn);
    } catch {
      // The storage is full: the page is only not found again after a restart.
    }
  }, [account, signIn, navId, pathname, search, hash, setPlace]);
};
