import React, { MouseEventHandler, ReactNode, useState } from 'react';
import {
  Avatar,
  Box,
  Button,
  color,
  config,
  Icon,
  Icons,
  Menu,
  RectCords,
  Text,
  toRem,
} from 'folds';
import { FocusTrap } from 'focus-trap-react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { getAddAccountPath } from '../../auth/addAccountPath';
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
import { useMenuInDrawer } from '../../../hooks/usePointerInput';
import { MobileActionMenu } from '../../../components/mobile-action-menu';
import { PopOut } from '../../../components/popout';
import { useSwitchAccount } from '../../../hooks/useSwitchAccount';
import { useAccount } from '../../../../backend/hooks';
import { useClientConfig } from '../../../hooks/useClientConfig';
import { useSetMobileNavOpen } from '../../../state/mobileNav';
import { readNavToActivePath } from '../../../state/navToActivePath';
import { getMxIdServer } from '../../../utils/matrix';

export type AddChoice = { account: string; name: string; picture: ReactNode };

type CreateTabProps = {
  /**
   * The account the button adds to, when it is not the open one: each of
   * its actions opens that account first, at the page it asks for.
   */
  account?: string;
  /**
   * The one "+" at the end of a phone's rail: its drawer starts with the
   * accounts' pictures (with two or more), the open one chosen, above what
   * can be added to it; Add Account is a button of its own below.
   */
  choices?: AddChoice[];
};

export function CreateTab({ account: fixed, choices }: CreateTabProps = {}) {
  const open = useAccount();
  const [chosen, setChosen] = useState<string>();
  // The drawer of a phone's "+" acts on the account picked in it.
  const picked = chosen && chosen !== open ? chosen : undefined;
  const account = choices ? picked : fixed;
  const location = useLocation();
  const switchTo = useSwitchAccount();
  const foreign = account !== undefined;
  const createSelected = useCreateSelected() && !foreign;
  const screenSize = useScreenSizeContext();

  const navigate = useNavigate();
  const setMobileNavOpen = useSetMobileNavOpen();
  const [menuCords, setMenuCords] = useState<RectCords>();
  const mobileMenu = useMenuInDrawer(menuCords);
  const [joinAddress, setJoinAddress] = useState(false);

  const handleMenu: MouseEventHandler<HTMLButtonElement> = (evt) => {
    setChosen(undefined);
    setMenuCords(menuCords ? undefined : evt.currentTarget.getBoundingClientRect());
  };

  /** Opens a page of the client in the account the button belongs to. */
  const openPage = (path: string) => {
    if (account !== undefined) {
      switchTo(account, { kind: 'path', path }).catch(() => undefined);
    } else {
      // Open already, it is no second step for Back.
      const same = (one: string) => one.replace(/\/+$/, '');
      navigate(path, { replace: same(path) === same(location.pathname) });
    }
  };

  const handleCreateSpace = () => {
    openPage(getCreatePath());
    // Asked for from the list lying over that very page.
    if (createSelected) setMobileNavOpen(false);
    setMenuCords(undefined);
  };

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

  const shownChoice = chosen ?? open;
  const options = (
    <>
      {choices && choices.length > 1 && (
        <Box direction="Column" gap="200" style={{ padding: config.space.S300 }}>
          <Text size="L400">
            Add to {choices.find((choice) => choice.account === shownChoice)?.name}
          </Text>
          <Box gap="300" wrap="Wrap" role="radiogroup" aria-label="Account">
            {choices.map((choice) => (
              <button
                key={choice.account}
                type="button"
                role="radio"
                aria-checked={choice.account === shownChoice}
                aria-label={choice.name}
                onClick={() => setChosen(choice.account)}
                style={{
                  position: 'relative',
                  flexShrink: 0,
                  width: toRem(44),
                  height: toRem(44),
                  padding: 0,
                  border: 'none',
                  borderRadius: config.radii.R400,
                  overflow: 'hidden',
                  background: 'none',
                  outline:
                    choice.account === shownChoice
                      ? `${config.borderWidth.B600} solid ${color.Primary.Main}`
                      : 'none',
                  outlineOffset: toRem(2),
                  opacity: choice.account === shownChoice ? 1 : 0.6,
                }}
              >
                <Avatar radii="400" style={{ position: 'relative', width: '100%', height: '100%' }}>
                  {choice.picture}
                </Avatar>
              </button>
            ))}
          </Box>
        </Box>
      )}
      <SequenceCard
        style={{ padding: config.space.S300 }}
        variant={choices ? 'SurfaceVariant' : 'Surface'}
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
        variant={choices ? 'SurfaceVariant' : 'Surface'}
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
        variant={choices ? 'SurfaceVariant' : 'Surface'}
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
    </>
  );
  const menu = (
    <Menu style={mobileMenu ? { width: '100%' } : undefined}>
      {choices ? (
        // What is added to the account picked stands together in one card;
        // another account is added to none of them, so it stands outside.
        <Box
          direction="Column"
          gap="400"
          style={{ padding: `${config.space.S200} ${config.space.S300}` }}
        >
          <Box
            direction="Column"
            data-testid="add-to-account"
            style={{
              backgroundColor: color.SurfaceVariant.Container,
              borderRadius: config.radii.R500,
              overflow: 'hidden',
            }}
          >
            {options}
          </Box>
          <Button
            as={Link}
            to={getAddAccountPath(location)}
            onClick={() => setMenuCords(undefined)}
            variant="Secondary"
            fill="Soft"
            size="500"
            radii="400"
            before={<Icon size="200" src={Icons.UserPlus} />}
            data-testid="add-account-tab"
          >
            <Text as="span" size="B500">
              Add Account
            </Text>
          </Button>
        </Box>
      ) : (
        <Box direction="Column">{options}</Box>
      )}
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
              aria-expanded={!!menuCords}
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
