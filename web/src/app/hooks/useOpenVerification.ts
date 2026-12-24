import { useCallback, useRef } from 'react';
import { useSetAtom } from 'jotai';
import { useSwitchAccount } from './useSwitchAccount';
import { openVerificationAtom } from '../state/verificationRequest';
import type { SwitchOutcome } from '../state/accountSwitch';

/**
 * Brings an account's verification into view: over what is open when the
 * account is the open one, `open`, else at its Home.
 */
export const useOpenVerification = (open: string | undefined) => {
  const switchAccount = useSwitchAccount();
  const setOpen = useSetAtom(openVerificationAtom);
  const openRef = useRef(open);
  openRef.current = open;
  return useCallback(
    async (
      account: string,
      options?: { notified: boolean }
    ): Promise<SwitchOutcome | undefined> => {
      setOpen({ account });
      if (openRef.current === account) return undefined;
      return switchAccount(account, { kind: 'home' }, options);
    },
    [switchAccount, setOpen]
  );
};
