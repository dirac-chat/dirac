import React, { MouseEventHandler, useState } from 'react';
import { Box, config, Icon, Icons, Menu, RectCords, Text } from 'folds';
import { FocusTrap } from 'focus-trap-react';
import { useNavigate } from 'react-router-dom';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../../../components/drawer/focusTrap';
import { SidebarAvatar, SidebarItem, SidebarItemTooltip } from '../../../components/sidebar';
import { stopPropagation } from '../../../utils/keyboard';
import { SequenceCard } from '../../../components/sequence-card';
import { SettingTile } from '../../../components/setting-tile';
import { ContainerColor } from '../../../styles/ContainerColor.css';
import {
  encodeSearchParamValueArray,
  getCreatePath,
  getExploreFeaturedPath,
  getExplorePath,
  getExploreServerPath,
  getSpaceLobbyPath,
  getSpacePath,
  joinPathComponent,
  withSearchParam,
} from '../../pathUtils';
import { useCreateSelected } from '../../../hooks/router/useCreateSelected';
import { JoinAddressPrompt } from '../../../components/join-address-prompt';
import { _RoomSearchParams } from '../../paths';
import { ScreenSize, useScreenSizeContext } from '../../../hooks/useScreenSize';
import { mobileOrTablet } from '../../../utils/user-agent';
import { MobileActionMenu } from '../../../components/mobile-action-menu';
import { PopOut } from '../../../components/popout';
import { useSwitchAccount } from '../../../hooks/useSwitchAccount';
import { useAccount } from '../../../../backend/hooks';
import { useClientConfig } from '../../../hooks/useClientConfig';
import { readNavToActivePath } from '../../../state/navToActivePath';
import { getMxIdServer } from '../../../utils/matrix';

type CreateTabProps = {
  /**
   * The account the button adds to, when it is not the open one: each of
   * its actions opens that account first, at the page it asks for.
   */
  account?: string;
};

export function CreateTab({ account }: CreateTabProps = {}) {
  const switchTo = useSwitchAccount();
  const foreign = account !== undefined;
  const createSelected = useCreateSelected() && !foreign;
  const screenSize = useScreenSizeContext();
  const mobileMenu = screenSize === ScreenSize.Mobile || mobileOrTablet();

  const navigate = useNavigate();
  const [menuCords, setMenuCords] = useState<RectCords>();
  const [joinAddress, setJoinAddress] = useState(false);

  const handleMenu: MouseEventHandler<HTMLButtonElement> = (evt) => {
    setMenuCords(menuCords ? undefined : evt.currentTarget.getBoundingClientRect());
  };

  /** Opens a page of the client in the account the button belongs to. */
  const openPage = (path: string) => {
    if (account !== undefined) {
      switchTo(account, { kind: 'path', path }).catch(() => undefined);
    } else {
      navigate(path);
    }
  };

  const handleCreateSpace = () => {
    openPage(getCreatePath());
    setMenuCords(undefined);
  };

  const open = useAccount();
  const clientConfig = useClientConfig();
  /** Where Explore opens in the account: where it was left, else its server. */
  const explorePath = (target: string): string => {
    if (screenSize === ScreenSize.Mobile) return getExplorePath();
    const saved = readNavToActivePath(target, 'explore');
    if (saved) return joinPathComponent(saved);
    if (clientConfig.featuredCommunities?.openAsDefault) return getExploreFeaturedPath();
    const server = getMxIdServer(target);
    return server ? getExploreServerPath(server) : getExplorePath();
  };

  const handleExplore = () => {
    openPage(explorePath(account ?? open));
    setMenuCords(undefined);
  };

  const handleJoinWithAddress = () => {
    setMenuCords(undefined);
    setTimeout(() => setJoinAddress(true), 100);
  };

  const menu = (
    <Menu style={mobileMenu ? { width: '100%' } : undefined}>
      <Box direction="Column">
        <SequenceCard
          style={{ padding: config.space.S300 }}
          variant="Surface"
          direction="Column"
          gap="100"
          radii="0"
          as="button"
          type="button"
          onClick={handleCreateSpace}
        >
          <SettingTile before={<Icon size="400" src={Icons.Space} />}>
            <Text size="H6">Create Space</Text>
            <Text size="T300" priority="300">
              Build a space for your community.
            </Text>
          </SettingTile>
        </SequenceCard>
        <SequenceCard
          style={{ padding: config.space.S300 }}
          variant="Surface"
          direction="Column"
          gap="100"
          radii="0"
          as="button"
          type="button"
          onClick={handleJoinWithAddress}
        >
          <SettingTile before={<Icon size="400" src={Icons.Link} />}>
            <Text size="H6">Join with Address</Text>
            <Text size="T300" priority="300">
              Become a part of existing community.
            </Text>
          </SettingTile>
        </SequenceCard>
        <SequenceCard
          style={{ padding: config.space.S300 }}
          variant="Surface"
          direction="Column"
          gap="100"
          radii="0"
          as="button"
          type="button"
          onClick={handleExplore}
          data-testid="explore-tab"
        >
          <SettingTile before={<Icon size="400" src={Icons.Explore} />}>
            <Text size="H6">Explore Community</Text>
            <Text size="T300" priority="300">
              Find public spaces and rooms to join.
            </Text>
          </SettingTile>
        </SequenceCard>
      </Box>
    </Menu>
  );

  return (
    <SidebarItem active={createSelected}>
      <SidebarItemTooltip tooltip="Add">
        {(triggerRef) => (
          <>
            {menuCords && mobileMenu && (
              <MobileActionMenu open requestClose={() => setMenuCords(undefined)}>
                {menu}
              </MobileActionMenu>
            )}
            {!mobileMenu && (
              <PopOut
                anchor={menuCords}
                position="Right"
                align="Center"
                content={
                  <FocusTrap
                    focusTrapOptions={{
                      returnFocusOnDeactivate: false,
                      initialFocus: false,
                      onDeactivate: () => setMenuCords(undefined),
                      clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
                      allowOutsideClick: drawerAwareAllowOutsideClick,
                      isKeyForward: (evt: KeyboardEvent) =>
                        evt.key === 'ArrowDown' || evt.key === 'ArrowRight',
                      isKeyBackward: (evt: KeyboardEvent) =>
                        evt.key === 'ArrowUp' || evt.key === 'ArrowLeft',
                      escapeDeactivates: stopPropagation,
                    }}
                  >
                    {menu}
                  </FocusTrap>
                }
              />
            )}
            <SidebarAvatar
              className={menuCords ? ContainerColor({ variant: 'Surface' }) : undefined}
              as="button"
              ref={triggerRef}
              outlined
              onClick={handleMenu}
              data-testid="create-tab"
              aria-label="Add"
            >
              <Icon src={Icons.Plus} />
            </SidebarAvatar>
            {joinAddress && (
              <JoinAddressPrompt
                onCancel={() => setJoinAddress(false)}
                onOpen={(roomIdOrAlias, viaServers) => {
                  setJoinAddress(false);
                  // On a desktop the space opens at its lobby, the page its
                  // own address leads to, so that the servers to reach it
                  // through are not lost on the way.
                  const path =
                    screenSize === ScreenSize.Mobile
                      ? getSpacePath(roomIdOrAlias)
                      : getSpaceLobbyPath(roomIdOrAlias);
                  openPage(
                    viaServers
                      ? withSearchParam<_RoomSearchParams>(path, {
                          viaServers: encodeSearchParamValueArray(viaServers),
                        })
                      : path
                  );
                }}
              />
            )}
          </>
        )}
      </SidebarItemTooltip>
    </SidebarItem>
  );
}
