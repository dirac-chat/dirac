import { useCallback } from 'react';
import { useAccount, useSignIn } from '../../backend/hooks';
import { dropLastingFailure, LastingFailure, tellLastingFailure } from '../state/lastingFailures';

/**
 * Tells, in every view, what failed of something that goes on without its
 * page, of the account this is used for, which need not be the open one.
 * Without a failure it takes back what was told of the same.
 */
export const useLastingFailure = () => {
  const account = useAccount();
  const signIn = useSignIn();
  return useCallback(
    (key: string, failure?: Pick<LastingFailure, 'message' | 'retry'>) => {
      if (failure) tellLastingFailure({ ...failure, account, signIn, key });
      else dropLastingFailure({ account, signIn }, key);
    },
    [account, signIn]
  );
};
