import React from 'react';
import { Icon, Icons } from 'folds';
import { SidebarAvatar, SidebarItem, SidebarItemTooltip } from '../../../components/sidebar';
import {
  useSettingsAddress,
  useSettingsPlace,
} from '../../../features/preferences/useSettingsPlace';
import * as tools from './RailTools.css';

const NAME = 'Settings';

/** Opens the settings over the page, and leaves them again. */
export function SettingsTab() {
  const place = useSettingsPlace();
  const shown = useSettingsAddress() !== undefined;
  const toggle = () => {
    if (shown) place.close();
    else place.open();
  };
  const gear = <Icon filled={shown} src={Icons.Setting} />;
  return (
    <SidebarItem
      as="button"
      type="button"
      active={shown}
      // They only lie over the page: what is open stays the current one.
      aria-current={undefined}
      aria-pressed={shown}
      aria-label={NAME}
      data-testid="account-tab"
      onClick={toggle}
    >
      <SidebarItemTooltip tooltip={NAME}>
        {(face) => (
          <SidebarAvatar className={tools.Quiet} outlined ref={face}>
            {gear}
          </SidebarAvatar>
        )}
      </SidebarItemTooltip>
    </SidebarItem>
  );
}
