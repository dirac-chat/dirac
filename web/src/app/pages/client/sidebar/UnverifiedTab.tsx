import React, { useEffect, useState } from 'react';
import { color, Icon, Icons } from 'folds';
import { SidebarAvatar, SidebarItem, SidebarItemTooltip } from '../../../components/sidebar';
import * as css from './UnverifiedTab.css';
import { useAccount, useStreamValue } from '../../../../backend/hooks';
import {
  SetUpRecovery,
  UnverifiedNotice,
  VerifyWithRecovery,
} from '../../../features/recovery/RecoveryDialogs';
import { RecoveryNeed, recoveryNeed } from '../../../features/recovery/recoveryNeed';

// A fresh login takes a moment to give a new account its identity; the device
// is unverified until then, and nobody should be told about that.
const SETTLE_MS = 10_000;

const TOOLTIP: Record<RecoveryNeed, string> = {
  verify: 'Unverified Device',
  unverified: 'Unverified Device',
  setup: 'Set Up Recovery',
};

/**
 * Appears in the sidebar while this device cannot read the account's
 * encrypted history, or while the account has no recovery to fall back on.
 */
export function UnverifiedTab() {
  const account = useAccount();
  const session = useStreamValue('session', {}, account);
  const current = recoveryNeed(session);

  const [need, setNeed] = useState<RecoveryNeed>();
  useEffect(() => {
    if (current !== 'unverified') {
      setNeed(current);
      return undefined;
    }
    const timer = window.setTimeout(() => setNeed(current), SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [current]);

  // The dialog outlives the need: setting recovery up ends the need while
  // the dialog is still showing the key.
  const [dialog, setDialog] = useState<RecoveryNeed>();
  const close = () => setDialog(undefined);

  const critical = need !== 'setup';
  return (
    <>
      {need && (
        <SidebarItem
          active={!!dialog}
          className={critical ? css.UnverifiedTab : undefined}
          as="button"
          type="button"
          data-testid="recovery-tab"
          data-need={need}
          onClick={() => setDialog(need)}
        >
          <SidebarItemTooltip
            tooltip={session?.identityReplaced ? 'Verify This Device Again' : TOOLTIP[need]}
          >
            {(triggerRef) => (
              <SidebarAvatar
                className={critical ? css.UnverifiedAvatar : css.UnverifiedOtherAvatar}
                ref={triggerRef}
                outlined
              >
                <Icon
                  style={{ color: critical ? color.Critical.Main : color.Warning.Main }}
                  src={Icons.ShieldUser}
                />
              </SidebarAvatar>
            )}
          </SidebarItemTooltip>
        </SidebarItem>
      )}
      {dialog === 'verify' && <VerifyWithRecovery onClose={close} />}
      {dialog === 'setup' && <SetUpRecovery onClose={close} />}
      {dialog === 'unverified' && <UnverifiedNotice onClose={close} />}
    </>
  );
}
