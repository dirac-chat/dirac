import React, { MouseEventHandler, ReactNode, RefObject, forwardRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Box, Icon, Icons, Menu, RectCords, config, toRem } from 'folds';
import { useAtomValue } from 'jotai';
import { FocusTrap } from 'focus-trap-react';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../../../components/drawer/focusTrap';
import { roomToUnreadAtom } from '../../../state/room/roomToUnread';
import { getHomePath, joinPathComponent } from '../../pathUtils';
import { useRoomsUnread } from '../../../state/hooks/unread';
import {
  SidebarAvatar,
  SidebarItem,
  SidebarItemBadge,
  SidebarItemTooltip,
} from '../../../components/sidebar';
import { useHomeSelected } from '../../../hooks/router/useHomeSelected';
import { UnreadBadge, unreadDescription } from '../../../components/unread-badge';
import { ScreenSize, useScreenSizeContext } from '../../../hooks/useScreenSize';
import { useNavToActivePathAtom } from '../../../state/hooks/navToActivePath';
import { useHomeRooms } from '../home/useHomeRooms';
import { MarkAsReadMenuItem } from '../../../components/MarkAsReadMenuItem';
import { stopPropagation } from '../../../utils/keyboard';
import { aggregateNotificationUnread } from '../../../hooks/useRoomsNotificationPreferences';
import type { Unread } from '../../../../types/matrix/room';
import { useMenuInDrawer } from '../../../hooks/usePointerInput';
import { MobileActionMenu } from '../../../components/mobile-action-menu';
import { PopOut } from '../../../components/popout';
import {
  AccountEverything,
  MarkEverythingReadMenuItem,
  ReorderAccountsMenuItem,
} from './OtherAccountTiles';

type HomeMenuProps = {
  requestClose: () => void;
  mobile?: boolean;
  onReorderAccounts?: () => void;
  everything?: AccountEverything;
};
const HomeMenu = forwardRef<HTMLDivElement, HomeMenuProps>(
  ({ requestClose, mobile, onReorderAccounts, everything }, ref) => {
    const orphanRooms = useHomeRooms();
    const unread = useRoomsUnread(orphanRooms, roomToUnreadAtom);

    return (
      <Menu ref={ref} style={mobile ? { width: '100%' } : { maxWidth: toRem(208), width: '100vw' }}>
        <Box
          direction="Column"
          gap="100"
          style={{ padding: mobile ? config.space.S200 : config.space.S100 }}
        >
          <MarkAsReadMenuItem
            roomIds={orphanRooms}
            requestClose={requestClose}
            size={mobile ? '400' : '300'}
            radii="300"
            aria-disabled={!unread}
          />
          {everything && (
            <MarkEverythingReadMenuItem
              everything={everything}
              close={requestClose}
              mobile={!!mobile}
            />
          )}
          {mobile && onReorderAccounts && (
            <ReorderAccountsMenuItem onReorder={onReorderAccounts} close={requestClose} />
          )}
        </Box>
      </Menu>
    );
  }
);

type HomeTabProps = {
  buttonRef?: RefObject<HTMLButtonElement | null>;
  /** What the tile shows: the account's avatar on the account rail. */
  avatar?: ReactNode;
  /** The tile's name, for its tooltip. */
  label?: string;
  /** The avatar's own class (the account rail frames it). */
  avatarClassName?: string;
  /** What the badge shows instead of Home's own unread (a collapsed group). */
  unread?: Unread;
  /** The account is open on one of its spaces: the dim mark beside it. */
  current?: boolean;
  /** Opens the Reorder Accounts sheet (from the drawer of a long press). */
  onReorderAccounts?: () => void;
  /** Every room of the account, for "Mark Everything as Read". */
  everything?: AccountEverything;
};

export function HomeTab({
  avatar,
  label,
  avatarClassName,
  unread,
  current,
  buttonRef,
  onReorderAccounts,
  everything,
}: HomeTabProps = {}) {
  const navigate = useNavigate();
  const screenSize = useScreenSizeContext();
  const navToActivePath = useAtomValue(useNavToActivePathAtom());

  const roomToUnread = useAtomValue(roomToUnreadAtom);
  const orphanRooms = useHomeRooms();
  const homeUnread = unread ?? aggregateNotificationUnread(orphanRooms, roomToUnread);
  const homeSelected = useHomeSelected();
  const [menuAnchor, setMenuAnchor] = useState<RectCords>();
  const mobileMenu = useMenuInDrawer(menuAnchor);

  const handleHomeClick = () => {
    const activePath = navToActivePath.get('home');
    if (activePath && screenSize !== ScreenSize.Mobile) {
      navigate(joinPathComponent(activePath));
      return;
    }

    navigate(getHomePath());
  };

  const handleContextMenu: MouseEventHandler<HTMLButtonElement> = (evt) => {
    evt.preventDefault();
    if (mobileMenu) {
      evt.stopPropagation();
    }
    const cords = evt.currentTarget.getBoundingClientRect();
    setMenuAnchor((currentState) => {
      if (currentState) return undefined;
      return cords;
    });
  };

  // The menu is beside the tile, not in it: a click in it must not open Home
  // (React passes events up through the menu's portal).
  return (
    <>
      <SidebarItem
        ref={buttonRef}
        active={homeSelected}
        as="button"
        type="button"
        onClick={handleHomeClick}
        // On the tile, not its picture: a touch lands on the tile's touch
        // target, above the picture, and a long press's menu with it.
        onContextMenu={handleContextMenu}
        data-testid="home-tab"
        data-account-current={current ? 'true' : undefined}
        aria-label={label ? `${label}: Home` : 'Home'}
        aria-description={unreadDescription(homeUnread)}
      >
        <SidebarItemTooltip tooltip={label ?? 'Home'}>
          {(triggerRef) => (
            <SidebarAvatar
              ref={triggerRef}
              className={avatarClassName}
              outlined={!avatar}
              data-touch-menu
            >
              {avatar ?? <Icon src={Icons.Home} filled={homeSelected} />}
            </SidebarAvatar>
          )}
        </SidebarItemTooltip>
        {homeUnread && (
          <SidebarItemBadge hasCount={homeUnread.total > 0}>
            <UnreadBadge highlight={homeUnread.highlight > 0} count={homeUnread.total} />
          </SidebarItemBadge>
        )}
      </SidebarItem>
      {menuAnchor && mobileMenu && (
        <MobileActionMenu open requestClose={() => setMenuAnchor(undefined)}>
          <HomeMenu
            mobile
            requestClose={() => setMenuAnchor(undefined)}
            onReorderAccounts={onReorderAccounts}
            everything={everything}
          />
        </MobileActionMenu>
      )}
      {menuAnchor && !mobileMenu && (
        <PopOut
          anchor={menuAnchor}
          givesFocusBack
          position="Right"
          align="Start"
          content={
            <FocusTrap
              focusTrapOptions={{
                initialFocus: false,
                returnFocusOnDeactivate: false,
                onDeactivate: () => setMenuAnchor(undefined),
                clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
                allowOutsideClick: drawerAwareAllowOutsideClick,
                isKeyForward: (evt: KeyboardEvent) => evt.key === 'ArrowDown',
                isKeyBackward: (evt: KeyboardEvent) => evt.key === 'ArrowUp',
                escapeDeactivates: stopPropagation,
              }}
            >
              <HomeMenu requestClose={() => setMenuAnchor(undefined)} everything={everything} />
            </FocusTrap>
          }
        />
      )}
    </>
  );
}
