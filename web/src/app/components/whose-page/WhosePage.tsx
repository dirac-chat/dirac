import React from 'react';
import { Text } from 'folds';
import { useAccount } from '../../../backend/hooks';
import { nameOf as accountName } from '../../pages/client/sidebar/AccountRail';
import { AccountFace } from '../../features/preferences/faces';
import { useSettingsAccounts } from '../../features/preferences/useSettingsAccounts';
import * as frame from '../../features/preferences/frame.css';
import { Spoken } from '../../styles/Text.css';

/** Whose account the page is for; nothing where there is only one. */
export function WhosePage({ phone }: { phone: boolean }) {
  const account = useAccount();
  const accounts = useSettingsAccounts();
  const own = accounts.find((one) => one.account === account);
  if (!own || accounts.length < 2) return null;
  const name = accountName(own);
  return (
    <span
      className={frame.Whose}
      // The picture alone needs no room for a name, and gives none of its own away.
      style={phone ? { padding: '0 5px', minWidth: 0, flexShrink: 0 } : undefined}
      title={own.account}
      data-testid="page-account"
    >
      <AccountFace who={own} size={20} round={6} />
      {phone ? (
        <span className={Spoken}>{name}</span>
      ) : (
        <Text as="span" size="T300" truncate>
          {name}
        </Text>
      )}
    </span>
  );
}
