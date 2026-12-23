import React, { ReactNode } from 'react';
import type { AccountSummary } from '../../../backend/protocol.gen';
import { useAccount } from '../../../backend/hooks';
import { OtherAccount } from '../../pages/client/sidebar/AccountRail';

/** What is below acts as `who`: its commands, its streams, its pictures. */
export function As({ who, children }: { who: AccountSummary; children: ReactNode }) {
  const now = useAccount();
  if (who.account === now) return children;
  return <OtherAccount summary={who}>{children}</OtherAccount>;
}
