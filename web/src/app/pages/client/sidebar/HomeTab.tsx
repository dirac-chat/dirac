import React, { ReactNode, Ref } from 'react';
import { Icon, Icons } from 'folds';
import { SidebarAvatar, SidebarItem, SidebarItemTooltip } from '../../../components/sidebar';
import { nameWithUnread } from '../../../components/unread-badge';
import { useHomeSelected } from '../../../hooks/router/useHomeSelected';
import { useRoomsUnread } from '../../../state/hooks/unread';
import { roomToUnreadAtom } from '../../../state/room/roomToUnread';
import type { Unread } from '../../../../types/matrix/room';
import { useDirectRooms } from '../direct/useDirectRooms';
import { useHomeRooms } from '../home/useHomeRooms';
import { AccountEverything, OtherTileMenu, UnreadMark, useTileMenu } from './OtherAccountTiles';
import { useOpenDestination } from './useOpenDestination';

type HomeMenuProps = {
  everything: AccountEverything;
  close: () => void;
  mobile: boolean;
  onReorderAccounts?: () => void;
  ref?: Ref<HTMLDivElement>;
};

/** The menu of the open account's picture, as those of the others have it. */
function HomeMenu(props: HomeMenuProps) {
  const directs = useDirectRooms();
  const others = useHomeRooms();
  const directsUnread = useRoomsUnread(directs, roomToUnreadAtom);
  const othersUnread = useRoomsUnread(others, roomToUnreadAtom);
  return (
    <OtherTileMenu
      rooms={[...directs, ...others]}
      unread={!!directsUnread || !!othersUnread}
      {...props}
    />
  );
}

type HomeTabProps = {
  buttonRef?: Ref<HTMLButtonElement>;
  /** The account's picture; without one, a house. */
  avatar?: ReactNode;
  avatarClassName?: string;
  /** Whose Home it is. */
  label?: string;
  unread?: Unread;
  /** The account is open, at one of its spaces. */
  current?: boolean;
  onReorderAccounts?: () => void;
  everything?: AccountEverything;
};

/** The open account's Home. */
export function HomeTab({
  buttonRef,
  avatar,
  avatarClassName,
  label,
  unread,
  current,
  onReorderAccounts,
  everything,
}: HomeTabProps) {
  const selected = useHomeSelected();
  const openDestination = useOpenDestination();
  const { onContextMenu, menu } = useTileMenu(
    (close, mobile) =>
      everything && (
        <HomeMenu
          everything={everything}
          close={close}
          mobile={mobile}
          onReorderAccounts={onReorderAccounts}
        />
      )
  );
  // The menu is beside the tile: a press in it is none of the tile.
  return (
    <>
      <SidebarItem
        ref={buttonRef}
        as="button"
        type="button"
        active={selected}
        aria-label={nameWithUnread(label === undefined ? 'Home' : `${label}: Home`, unread)}
        data-testid="home-tab"
        data-touch-menu
        data-account-current={!!current}
        onClick={() => openDestination({ kind: 'home' })}
        onContextMenu={everything && onContextMenu}
      >
        <SidebarItemTooltip tooltip={label ?? 'Home'}>
          {(triggerRef) => (
            <SidebarAvatar ref={triggerRef} outlined={!avatar} className={avatarClassName}>
              {avatar ?? <Icon src={Icons.Home} filled={selected} />}
            </SidebarAvatar>
          )}
        </SidebarItemTooltip>
        <UnreadMark unread={unread} />
      </SidebarItem>
      {menu}
    </>
  );
}
