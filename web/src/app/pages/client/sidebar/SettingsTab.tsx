import React, { useState } from 'react';
import { Icon, Icons } from 'folds';
import { SidebarItem, SidebarItemTooltip, SidebarAvatar } from '../../../components/sidebar';
import { Settings } from '../../../features/settings';
import { SettingsModal } from '../../../components/SettingsModal';

/** The gear at the bottom of the rail; it opens the open account's settings. */
export function SettingsTab() {
  const [settings, setSettings] = useState(false);

  const closeSettings = () => setSettings(false);

  return (
    <>
      <SidebarItem
        active={settings}
        as="button"
        type="button"
        data-testid="account-tab"
        aria-label="Settings"
        onClick={() => setSettings(true)}
      >
        <SidebarItemTooltip tooltip="Settings">
          {(triggerRef) => (
            <SidebarAvatar ref={triggerRef} outlined>
              <Icon src={Icons.Setting} />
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
