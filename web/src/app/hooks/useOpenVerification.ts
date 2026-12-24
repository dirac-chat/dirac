import { useCallback, useRef } from 'react';
import { useSetAtom } from 'jotai';
import { useSwitchAccount } from './useSwitchAccount';
import { openVerificationAtom } from '../state/verificationRequest';
import type { SwitchOutcome } from '../state/accountSwitch';

/**
 * Brings the verification a notification told of into view: over what is open
 * when its account is the open one, `open`, else at its Home.
 */
export const useOpenVerification = (open: string | undefined) => {
  const switchAccount = useSwitchAccount();
  const setOpen = useSetAtom(openVerificationAtom);
  const openRef = useRef(open);
  openRef.current = open;
  return useCallback(
    async (account: string): Promise<SwitchOutcome | undefined> => {
      setOpen({ account });
      if (openRef.current === account) return undefined;
      return switchAccount(account, { kind: 'home' }, { notified: true });
    },
    [switchAccount, setOpen]
  );
};
