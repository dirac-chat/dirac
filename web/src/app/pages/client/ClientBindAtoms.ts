import { ReactNode } from 'react';

import { useBindAtoms } from '../../state/hooks/useBindAtoms';
import { useUnreadRules } from '../../state/hooks/useUnreadRules';

type ClientBindAtomsProps = {
  children: ReactNode;
};
export function ClientBindAtoms({ children }: ClientBindAtomsProps) {
  useUnreadRules();
  useBindAtoms();

  return children;
}
