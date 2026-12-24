import type { ReactNode } from 'react';
import { useBindAtoms } from '../../state/hooks/useBindAtoms';

/** Keeps the lists of the open account's rooms, which what is below reads. */
export function ClientBindAtoms({ children }: { children: ReactNode }) {
  useBindAtoms();
  return children;
}
