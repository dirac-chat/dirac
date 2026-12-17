import { ReactNode, useLayoutEffect, useState } from 'react';
import { useStore } from 'jotai';

import { atomsOwnerKey, boundAtomsOwnerAtom, useBindAtoms } from '../../state/hooks/useBindAtoms';
import { usePrefetchLinkPreviews } from '../../state/hooks/usePrefetchLinkPreviews';
import { useUnreadRules } from '../../state/hooks/useUnreadRules';
import { useAccount, useSignIn } from '../../../backend/hooks';

type ClientBindAtomsProps = {
  children: ReactNode;
};
export function ClientBindAtoms({ children }: ClientBindAtomsProps) {
  useUnreadRules();
  usePrefetchLinkPreviews();
  useBindAtoms();
  const account = useAccount();
  const signIn = useSignIn();
  const store = useStore();
  const key = atomsOwnerKey(account, signIn);
  // Until the atoms hold this account's rooms, nothing below renders: no
  // frame and no effect sees another account's. The binder fills them in a
  // layout effect before this one, so the re-render comes before the paint.
  const [bound, setBound] = useState(() => store.get(boundAtomsOwnerAtom) === key);
  useLayoutEffect(() => {
    setBound(store.get(boundAtomsOwnerAtom) === key);
  }, [store, key]);

  return bound ? children : null;
}
