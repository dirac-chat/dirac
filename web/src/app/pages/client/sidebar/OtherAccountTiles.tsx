import React, { MouseEventHandler, ReactNode, Ref, useCallback, useState } from 'react';
import {
  Box,
  Icon,
  IconButton,
  Icons,
  Menu,
  MenuItem,
  RectCords,
  Text,
  config,
  toRem,
} from 'folds';
import { FocusTrap } from 'focus-trap-react';
import type { RoomSummary } from '../../../../backend/protocol.gen';
import { useCommand } from '../../../../backend/hooks';
import {
  SidebarAvatar,
  SidebarFolder,
  SidebarItem,
  SidebarItemBadge,
  SidebarItemTooltip,
} from '../../../components/sidebar';
import { UnreadBadge } from '../../../components/unread-badge';
import { RoomAvatar } from '../../../components/room-avatar';
import { MarkAsReadMenuItem } from '../../../components/MarkAsReadMenuItem';
import { MobileActionMenu } from '../../../components/mobile-action-menu';
import { PopOut } from '../../../components/popout';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../../../components/drawer/focusTrap';
import { nameInitials } from '../../../utils/common';
import { isRoomAlias } from '../../../utils/matrix';
import { copyToClipboard } from '../../../utils/dom';
import { stopPropagation } from '../../../utils/keyboard';
import { mobileOrTablet } from '../../../utils/user-agent';
import { getMatrixToRoom } from '../../../plugins/matrix-to';
import { ScreenSize, useScreenSizeContext } from '../../../hooks/useScreenSize';
import type { ISidebarFolder } from '../../../hooks/useSidebarItems';
import type { Unread } from '../../../../types/matrix/room';

export function UnreadMark({ unread }: { unread: Unread | undefined }) {
  if (!unread) return null;
  return (
    <SidebarItemBadge hasCount={unread.total > 0}>
      <UnreadBadge highlight={unread.highlight > 0} count={unread.total} />
    </SidebarItemBadge>
  );
}

/**
 * A right-click (or long-press) menu on a tile of the rail. Everything in it
 * runs below the tile's own account binding, so it acts as that account.
 */
export function useTileMenu(render: (close: () => void, mobile: boolean) => ReactNode) {
  const screenSize = useScreenSizeContext();
  const mobileMenu = screenSize === ScreenSize.Mobile || mobileOrTablet();
  const [anchor, setAnchor] = useState<RectCords>();
  const close = useCallback(() => setAnchor(undefined), []);
  const onContextMenu: MouseEventHandler<HTMLElement> = (evt) => {
    evt.preventDefault();
    if (mobileMenu) evt.stopPropagation();
    const cords = evt.currentTarget.getBoundingClientRect();
    setAnchor((current) => (current ? undefined : cords));
  };
  let menu: ReactNode = null;
  if (anchor && mobileMenu) {
    menu = (
      <MobileActionMenu open requestClose={close}>
        {render(close, true)}
      </MobileActionMenu>
    );
  } else if (anchor) {
    menu = (
      <PopOut
        anchor={anchor}
        position="Right"
        align="Start"
        content={
          <FocusTrap
            focusTrapOptions={{
              initialFocus: false,
              returnFocusOnDeactivate: false,
              onDeactivate: close,
              clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
              allowOutsideClick: drawerAwareAllowOutsideClick,
              isKeyForward: (evt: KeyboardEvent) => evt.key === 'ArrowDown',
              isKeyBackward: (evt: KeyboardEvent) => evt.key === 'ArrowUp',
              escapeDeactivates: stopPropagation,
            }}
          >
            {render(close, false)}
          </FocusTrap>
        }
      />
    );
  }
  return { onContextMenu, menu };
}

type TileMenuProps = {
  /** The rooms "Mark as Read" marks. */
  rooms: string[];
  unread: boolean;
  /** The space whose link "Copy Link" copies. */
  space?: RoomSummary;
  close: () => void;
  mobile: boolean;
  ref?: Ref<HTMLDivElement>;
};

/** The menu of another account's space or Home: as that account. */
export function OtherTileMenu({ rooms, unread, space, close, mobile, ref }: TileMenuProps) {
  const command = useCommand();
  const copyLink = async () => {
    if (!space) return;
    const alias = space.canonicalAlias && isRoomAlias(space.canonicalAlias);
    const idOrAlias = alias && space.canonicalAlias ? space.canonicalAlias : space.roomId;
    // A link by room ID only works with servers to reach the space through.
    const via = alias
      ? undefined
      : await command('room.via', { roomId: space.roomId }).catch(() => undefined);
    copyToClipboard(getMatrixToRoom(idOrAlias, via));
    close();
  };
  return (
    <Menu ref={ref} style={mobile ? { width: '100%' } : { maxWidth: toRem(160), width: '100vw' }}>
      <Box
        direction="Column"
        gap="100"
        style={{ padding: mobile ? config.space.S200 : config.space.S100 }}
      >
        <MarkAsReadMenuItem
          roomIds={rooms}
          requestClose={close}
          size={mobile ? '400' : '300'}
          radii="300"
          aria-disabled={!unread}
        />
        {space && (
          <MenuItem
            onClick={copyLink}
            size={mobile ? '400' : '300'}
            after={<Icon size="100" src={Icons.Link} />}
            radii="300"
          >
            <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
              Copy Link
            </Text>
          </MenuItem>
        )}
      </Box>
    </Menu>
  );
}

type SpaceTileProps = {
  space: RoomSummary;
  /** Whether its picture may load (through the account's own media client). */
  picture: boolean;
  unread: Unread | undefined;
  rooms: string[];
  onOpen: () => void;
};

/** A space of another account: one click opens it there. */
export function OtherSpaceTile({ space, picture, unread, rooms, onOpen }: SpaceTileProps) {
  const { onContextMenu, menu } = useTileMenu((close, mobile) => (
    <OtherTileMenu rooms={rooms} unread={!!unread} space={space} close={close} mobile={mobile} />
  ));
  // The menu is beside the tile, not in it: a click in it must not reach
  // the tile, which would open the space (React passes events up through
  // the menu's portal).
  return (
    <>
      <SidebarItem
        as="button"
        type="button"
        data-id={space.roomId}
        aria-label={space.name}
        onClick={onOpen}
        onContextMenu={onContextMenu}
      >
        <SidebarItemTooltip tooltip={space.name}>
          {(triggerRef) => (
            <SidebarAvatar ref={triggerRef}>
              <RoomAvatar
                roomId={space.roomId}
                src={picture ? space.avatarUrl : undefined}
                alt={space.name}
                renderFallback={() => <Text size="H4">{nameInitials(space.name, 2)}</Text>}
              />
            </SidebarAvatar>
          )}
        </SidebarItemTooltip>
        <UnreadMark unread={unread} />
      </SidebarItem>
      {menu}
    </>
  );
}

type FolderProps = {
  folder: ISidebarFolder;
  spaces: RoomSummary[];
  picture: boolean;
  unread: Unread | undefined;
  opened: boolean;
  onToggle: (folderId: string) => void;
  children: ReactNode;
};

/**
 * A folder of another account's spaces, open or closed as that account left
 * it on this device; opening or closing it here is kept for that account.
 */
export function OtherFolder({
  folder,
  spaces,
  picture,
  unread,
  opened,
  onToggle,
  children,
}: FolderProps) {
  if (opened) {
    return (
      <SidebarFolder state="Open" data-folder-id={folder.id}>
        <SidebarAvatar size="300">
          <IconButton
            data-id={folder.id}
            size="300"
            variant="Background"
            aria-label="Close folder"
            onClick={() => onToggle(folder.id)}
          >
            <Icon size="400" src={Icons.ChevronTop} filled />
          </IconButton>
        </SidebarAvatar>
        {children}
      </SidebarFolder>
    );
  }
  const name = folder.name ?? spaces.map((space) => space.name).join(', ');
  return (
    <SidebarItem
      as="button"
      type="button"
      data-id={folder.id}
      data-folder-id={folder.id}
      aria-label={name}
      onClick={() => onToggle(folder.id)}
    >
      <SidebarItemTooltip tooltip={name}>
        {(tooltipRef) => (
          <SidebarFolder ref={tooltipRef}>
            {spaces.map((space) => (
              <SidebarAvatar key={space.roomId} size="200" radii="300">
                <RoomAvatar
                  roomId={space.roomId}
                  src={picture ? space.avatarUrl : undefined}
                  alt={space.name}
                  renderFallback={() => (
                    <Text size="Inherit">
                      <b>{nameInitials(space.name, 2)}</b>
                    </Text>
                  )}
                />
              </SidebarAvatar>
            ))}
          </SidebarFolder>
        )}
      </SidebarItemTooltip>
      <UnreadMark unread={unread} />
    </SidebarItem>
  );
}
