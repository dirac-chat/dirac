import { type ReactNode, useLayoutEffect, useState } from 'react';
import { useStore } from 'jotai';
import { useAccount, useSignIn } from '../../../backend/hooks';
import { atomsOwnerKey, boundAtomsOwnerAtom, useBindAtoms } from '../../state/hooks/useBindAtoms';

/**
 * Keeps the lists of the open account's rooms, which what is below reads. It
 * is there only once they are this account's: they are filled before the
 * first paint, and no frame shows them empty or another account's.
 */
export function ClientBindAtoms({ children }: { children: ReactNode }) {
  useBindAtoms();
  const store = useStore();
  const owner = atomsOwnerKey(useAccount(), useSignIn());
  const [filled, setFilled] = useState(() => store.get(boundAtomsOwnerAtom) === owner);
  useLayoutEffect(() => {
    setFilled(store.get(boundAtomsOwnerAtom) === owner);
  }, [store, owner]);
  return filled ? children : null;
}
