import React, { useState } from 'react';
import { Text } from 'folds';
import { SidebarItem, SidebarItemTooltip, SidebarAvatar } from '../../../components/sidebar';
import { UserAvatar } from '../../../components/user-avatar';
import { getMxIdLocalPart } from '../../../utils/matrix';
import { nameInitials } from '../../../utils/common';
import { useAccount, useStreamItem } from '../../../../backend/hooks';
import { Settings } from '../../../features/settings';
import { SettingsModal } from '../../../components/SettingsModal';

/** The account at the bottom of the sidebar; it opens the settings. */
export function SettingsTab() {
  const account = useAccount();
  const summary = useStreamItem('accounts', {}, undefined, account);
  const [settings, setSettings] = useState(false);

  const displayName = summary?.displayName ?? getMxIdLocalPart(account) ?? account;
  const closeSettings = () => setSettings(false);

  return (
    <>
      <SidebarItem
        active={settings}
        as="button"
        type="button"
        data-testid="account-tab"
        onClick={() => setSettings(true)}
      >
        <SidebarItemTooltip tooltip="User Settings">
          {(triggerRef) => (
            <SidebarAvatar ref={triggerRef}>
              <UserAvatar
                userId={account}
                src={summary?.avatarUrl}
                renderFallback={() => <Text size="H4">{nameInitials(displayName)}</Text>}
              />
            </SidebarAvatar>
          )}
        </SidebarItemTooltip>
      </SidebarItem>
      {settings && (
        <SettingsModal requestClose={closeSettings}>
          <Settings requestClose={closeSettings} />
        </SettingsModal>
      )}
    </>
  );
}
