import React, { useEffect, useLayoutEffect, useSyncExternalStore } from 'react';
import { Dialog, Overlay, OverlayBackdrop } from 'folds';
import { useLocation } from 'react-router-dom';
import type { AccountSummary } from '../../../backend/protocol.gen';
import { DialogTrap } from '../../components/DialogTrap';
import { OverlayCenter } from '../../components/OverlayCenter';
import { useModalHistoryClose } from '../../hooks/useModalHistoryClose';
import {
  getAccountRecovery,
  setAccountRecovery,
  subscribeAccountRecovery,
} from '../../state/accountSwitch';
import { AccountProblem, hasProblem } from './AccountProblem';
import { setOverlayBackHandler } from './androidBack';

const close = () => setAccountRecovery(undefined);

function RecoveryDialog({ summary }: { summary: AccountSummary }) {
  useModalHistoryClose('account-recovery', close);
  // It lies above whatever was open as the account was asked for.
  useLayoutEffect(
    () =>
      setOverlayBackHandler(
        () => {
          close();
          return true;
        },
        { beforeModalHistory: true }
      ),
    []
  );
  return (
    <Overlay open backdrop={<OverlayBackdrop />}>
      <OverlayCenter>
        <DialogTrap requestClose={close}>
          <Dialog
            role="dialog"
            aria-modal
            aria-label={summary.userId ?? summary.account}
            variant="Surface"
            data-testid="account-recovery"
          >
            {/* A question asked of one account is not answered for the next. The dialog itself
                stays: as one goes, it closes what is asked for. */}
            <AccountProblem
              key={`${summary.slot} ${summary.signIn ?? ''}`}
              summary={summary}
              signIn={summary.signIn}
            />
          </Dialog>
        </DialogTrap>
      </OverlayCenter>
    </Overlay>
  );
}

/**
 * What keeps an account from opening that was asked for from the page of
 * another one, over that page. It goes with the page, and once the account
 * can be opened again.
 */
export function AccountRecovery({ accounts }: { accounts: readonly AccountSummary[] }) {
  const recovery = useSyncExternalStore(subscribeAccountRecovery, getAccountRecovery);
  const { key } = useLocation();
  const summary = recovery && accounts.find(({ slot }) => slot === recovery.slot);
  const shown =
    summary &&
    recovery.fromKey === key &&
    hasProblem(summary) &&
    summary.account === recovery.account;
  useEffect(() => {
    if (recovery && !shown) close();
  }, [recovery, shown]);
  return shown ? <RecoveryDialog summary={summary} /> : null;
}
