import React, { MouseEventHandler, useState } from 'react';
import { Box, Menu, MenuItem, RectCords, Text, config, toRem } from 'folds';
import FocusTrap from 'focus-trap-react';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../../../components/drawer/focusTrap';
import { SidebarItem, SidebarItemTooltip, SidebarAvatar } from '../../../components/sidebar';
import { UserAvatar } from '../../../components/user-avatar';
import { getMxIdLocalPart } from '../../../utils/matrix';
import { nameInitials } from '../../../utils/common';
import { stopPropagation } from '../../../utils/keyboard';
import { PopOut } from '../../../components/popout';
import { useAccount, useStreamItem } from '../../../../backend/hooks';
import { useAppBackend } from '../../../components/BackendLoader';
import { removeAccount } from '../../../utils/accountRemoval';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';

/**
 * The account at the bottom of the sidebar. The settings it used to open
 * have not moved to the backend yet; until they have, it offers logging out.
 */
export function SettingsTab() {
  const backend = useAppBackend();
  const account = useAccount();
  const summary = useStreamItem('accounts', {}, undefined, account);
  const [menuAnchor, setMenuAnchor] = useState<RectCords>();

  const displayName = summary?.displayName ?? getMxIdLocalPart(account) ?? account;

  const [logoutState, logout] = useAsyncCallback(() => removeAccount(backend, account));
  const loggingOut = logoutState.status === AsyncStatus.Loading;

  const handleToggle: MouseEventHandler<HTMLButtonElement> = (evt) => {
    const cords = evt.currentTarget.getBoundingClientRect();
    setMenuAnchor((current) => (current ? undefined : cords));
  };

  return (
    <SidebarItem
      active={!!menuAnchor}
      as="button"
      type="button"
      data-testid="account-tab"
      onClick={handleToggle}
    >
      <SidebarItemTooltip tooltip={menuAnchor ? undefined : displayName}>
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
      {menuAnchor && (
        <PopOut
          anchor={menuAnchor}
          position="Right"
          align="End"
          content={
            <FocusTrap
              focusTrapOptions={{
                initialFocus: false,
                returnFocusOnDeactivate: false,
                onDeactivate: () => setMenuAnchor(undefined),
                clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
                allowOutsideClick: drawerAwareAllowOutsideClick,
                escapeDeactivates: stopPropagation,
              }}
            >
              <Menu style={{ maxWidth: toRem(240), width: '100vw' }}>
                <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
                  <Box direction="Column" style={{ padding: config.space.S200 }}>
                    <Text size="T300" truncate>
                      <b>{displayName}</b>
                    </Text>
                    <Text size="T200" priority="300" truncate>
                      {account}
                    </Text>
                  </Box>
                  <MenuItem
                    onClick={() => logout().catch(() => undefined)}
                    size="300"
                    radii="300"
                    variant="Critical"
                    fill="None"
                    aria-disabled={loggingOut}
                  >
                    <Text as="span" size="T300" truncate>
                      {loggingOut ? 'Logging out...' : 'Logout'}
                    </Text>
                  </MenuItem>
                </Box>
              </Menu>
            </FocusTrap>
          }
        />
      )}
    </SidebarItem>
  );
}
