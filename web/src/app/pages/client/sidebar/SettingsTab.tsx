import React from 'react';
import { Icon, Icons } from 'folds';
import { SidebarAvatar, SidebarItem, SidebarItemTooltip } from '../../../components/sidebar';
import {
  useSettingsAddress,
  useSettingsPlace,
} from '../../../features/preferences/useSettingsPlace';
import * as tools from './RailTools.css';

/** Opens the settings over the page, and leaves them again. */
export function SettingsTab() {
  const { open, close } = useSettingsPlace();
  const shown = useSettingsAddress() !== undefined;
  return (
    <SidebarItem
      as="button"
      type="button"
      active={shown}
      // They only lie over the page: what is open stays the current one.
      aria-current={undefined}
      aria-pressed={shown}
      aria-label="Settings"
      data-testid="account-tab"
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
