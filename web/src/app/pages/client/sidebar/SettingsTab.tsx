import React from 'react';
import { Icon, Icons } from 'folds';
import { SidebarItem, SidebarItemTooltip, SidebarAvatar } from '../../../components/sidebar';
import {
  useSettingsAddress,
  useSettingsPlace,
} from '../../../features/preferences/useSettingsPlace';
import * as tools from './RailTools.css';

/** The gear at the top of the rail; it opens the settings, and leaves them again. */
export function SettingsTab() {
  const shown = useSettingsAddress() !== undefined;
  const { open, close } = useSettingsPlace();

  return (
    <SidebarItem
      active={shown}
      as="button"
      type="button"
      data-testid="account-tab"
      aria-label="Settings"
      aria-pressed={shown}
      onClick={() => (shown ? close() : open())}
    >
      <SidebarItemTooltip tooltip="Settings">
        {(triggerRef) => (
          <SidebarAvatar ref={triggerRef} outlined className={tools.Quiet}>
            <Icon src={Icons.Setting} filled={shown} />
          </SidebarAvatar>
        )}
      </SidebarItemTooltip>
    </SidebarItem>
  );
}
