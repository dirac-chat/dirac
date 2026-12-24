import React, {
  Fragment,
  ReactNode,
  Ref,
  RefObject,
  memo,
  useCallback,
  useMemo,
  useRef,
} from 'react';
import { useAtom, useAtomValue } from 'jotai';
import { selectAtom } from 'jotai/utils';
import { Icon, IconButton, Icons, Text } from 'folds';
import type { ArrangedPlace, RoomSummary } from '../../../../backend/protocol.gen';
import { useAccount, useStreamItemsByKey } from '../../../../backend/hooks';
import {
  SidebarAvatar,
  SidebarFolder,
  SidebarItem,
  SidebarItemTooltip,
  SidebarStack,
} from '../../../components/sidebar';
import { RoomAvatar } from '../../../components/room-avatar';
import { SidebarFolderEdge } from '../../../components/sidebar/Sidebar.css';
import { nameWithUnread } from '../../../components/unread-badge';
import { useOpenSettings } from '../../../features/preferences/useSettingsPlace';
import { useSelectedSpace } from '../../../hooks/router/useSelectedSpace';
import { useRoomSummary, useRooms } from '../../../hooks/useRooms';
import { unreadOfSpaces } from '../../../hooks/useRoomsNotificationPreferences';
import { ISidebarFolder, SidebarItems, useSpacesArrangement } from '../../../hooks/useSidebarItems';
import { useOpenedSidebarFolderAtom } from '../../../state/hooks/openedSidebarFolder';
import {
  useOrphanSpaces,
  useRecursiveChildScope,
  useSpaceChildren,
} from '../../../state/hooks/roomSelectors';
import { useRoomUnread } from '../../../state/hooks/unread';
import { allRoomsAtom } from '../../../state/room-list/roomList';
import { roomToParentsAtom } from '../../../state/room/roomToParents';
import { roomToUnreadAtom, unreadEqual } from '../../../state/room/roomToUnread';
import { spaceInviteAtom } from '../../../state/spaceInvite';
import type { Unread } from '../../../../types/matrix/room';
import { nameInitials } from '../../../utils/common';
import * as css from './AccountRail.css';
import { dropKinds, droppedAt, stepped } from './arrangeItems';
import { OtherSpaceMenu, SpaceMenuActions, UnreadMark, useTileMenu } from './OtherAccountTiles';
import { RailSlot, useRailGroup } from './RailSlot';
import { useOpenDestination } from './useOpenDestination';
import { useRailOrder } from './useRailOrder';
import { edgeProps, useFrameMarks, useMovableTile, useSpaceDrag } from './useSpaceDrag';

/** How large the letters are on a tile, on one in an open folder, and in a closed one. */
type Letters = 'H4' | 'H6' | 'Inherit';

/** The picture of a space, or the first letters of its name. */
function SpacePicture({ space, letters }: { space: RoomSummary; letters: Letters }) {
  return (
    <RoomAvatar
      roomId={space.roomId}
      src={space.avatarUrl}
      alt={space.name}
      renderFallback={() => (
        <Text size={letters}>
          {letters === 'Inherit' ? (
            <b>{nameInitials(space.name, 2)}</b>
          ) : (
            nameInitials(space.name, 2)
          )}
        </Text>
      )}
    />
  );
}

type SpaceMenuProps = {
  space: RoomSummary;
  unread: boolean;
  /** Takes the space off the rail; absent where it stands by itself. */
  remove?: () => void;
  close: () => void;
  mobile: boolean;
  ref?: Ref<HTMLDivElement>;
};

/**
 * The menu of a space of the open account, as those of the others have it. The
 * people to invite are asked for over it.
 */
function SpaceMenu({ space, remove, ...props }: SpaceMenuProps) {
  const { roomId } = space;
  const below = useRecursiveChildScope(useRooms(), useAtomValue(roomToParentsAtom));
  const rooms = useSpaceChildren(allRoomsAtom, roomId, below);
  const { pinned, togglePin } = useRailGroup();
  const [invited, invite] = useAtom(spaceInviteAtom);
  const openSettings = useOpenSettings();
  const actions: SpaceMenuActions = {
    unpin: remove,
    pinned: pinned.has(roomId),
    togglePin: () => togglePin?.(roomId),
    invite: () => invite({ roomId }),
    settings: () => openSettings({ room: roomId }),
  };
  const inviting = invited?.roomId === roomId;
  return (
    <OtherSpaceMenu space={space} rooms={rooms} actions={actions} inviting={inviting} {...props} />
  );
}

type SpaceTileProps = {
  spaceId: string;
  open: boolean;
  onOpen: (spaceId: string) => void;
  onRemove?: (spaceId: string) => void;
  /** For a space of a folder, while its account is collapsed. */
  standIn?: boolean;
  /** Among the spaces of an open folder, where the tiles are smaller. */
  inFolder?: boolean;
};

/** There can be hundreds: one is drawn again only for what it shows itself. */
const SpaceTile = memo((props: SpaceTileProps) => {
  const { spaceId, open, onOpen, onRemove, standIn, inFolder } = props;
  const space = useRoomSummary(spaceId);
  const unread = useRoomUnread(spaceId, roomToUnreadAtom);
  const { pinned } = useRailGroup();
  const tile = useMovableTile(spaceId, standIn);
  const { onContextMenu, menu } = useTileMenu(
    (close, mobile) =>
      space && (
        <SpaceMenu
          space={space}
          unread={!!unread}
          remove={onRemove && (() => onRemove(spaceId))}
          close={close}
          mobile={mobile}
        />
      )
  );
  if (!space) return null;
  // The menu is beside the tile: a press in it is none of the tile.
  return (
    <>
      <SidebarItem
        {...tile}
        as="button"
        type="button"
        active={open}
        data-id={spaceId}
        data-pinned={pinned.has(spaceId) || undefined}
        aria-label={nameWithUnread(space.name, unread)}
        onClick={() => onOpen(spaceId)}
        onContextMenu={onContextMenu}
      >
        <SidebarItemTooltip tooltip={!tile['data-drag-source'] && space.name}>
          {(triggerRef) => (
            <SidebarAvatar ref={triggerRef} size={inFolder ? '300' : '400'}>
              <SpacePicture space={space} letters={inFolder ? 'H6' : 'H4'} />
            </SidebarAvatar>
          )}
        </SidebarItemTooltip>
        <UnreadMark unread={unread} />
      </SidebarItem>
      {menu}
    </>
  );
});

/** What is unread in several spaces together, each room counted once. */
const useUnreadOf = (spaceIds: string[]): Unread | undefined =>
  useAtomValue(
    useMemo(
      () =>
        selectAtom(
          roomToUnreadAtom,
          (roomToUnread) => unreadOfSpaces(spaceIds, roomToUnread),
          (a, b) => a === b || (!!a && !!b && unreadEqual(a, b))
        ),
      [spaceIds]
    )
  );

type ClosedFolderProps = { folder: ISidebarFolder; open: boolean; onToggle: () => void };

/** The spaces of a folder in small. Without a name of its own it goes by theirs. */
function ClosedFolder({ folder, open, onToggle }: ClosedFolderProps) {
  const spaces = useStreamItemsByKey('rooms', {}, useAccount(), folder.content).flatMap(
    (space) => space ?? []
  );
  const unread = useUnreadOf(folder.content);
  const tile = useMovableTile(folder.id);
  const name = folder.name ?? spaces.map((space) => space.name).join(', ');
  return (
    <SidebarItem
      {...tile}
      as="button"
      type="button"
      active={open}
      data-id={folder.id}
      data-folder-id={folder.id}
      aria-label={nameWithUnread(name, unread)}
      onClick={onToggle}
    >
      <SidebarItemTooltip tooltip={!tile['data-drag-source'] && name}>
        {(triggerRef) => (
          <SidebarFolder ref={triggerRef}>
            {spaces.map((space) => (
              <SidebarAvatar key={space.roomId} size="200" radii="300">
                <SpacePicture space={space} letters="Inherit" />
              </SidebarAvatar>
            ))}
          </SidebarFolder>
        )}
      </SidebarItemTooltip>
      <UnreadMark unread={unread} />
    </SidebarItem>
  );
}

type OpenedFolderProps = { folderId: string; onToggle: () => void; children: ReactNode };

function OpenedFolder({ folderId, onToggle, children }: OpenedFolderProps) {
  const marks = useFrameMarks(folderId);
  return (
    <SidebarFolder state="Open" data-folder-id={folderId} {...marks}>
      <div className={SidebarFolderEdge} {...edgeProps(folderId, 'above')} />
      <SidebarAvatar size="300">
        <IconButton
          data-id={folderId}
          size="300"
          variant="Background"
          aria-label="Close folder"
          onClick={onToggle}
        >
          <Icon size="400" src={Icons.ChevronTop} filled />
        </IconButton>
      </SidebarAvatar>
      {children}
      <div className={SidebarFolderEdge} {...edgeProps(folderId, 'below')} />
    </SidebarFolder>
  );
}

type SpaceTabsProps = {
  scrollRef: RefObject<HTMLElement | null>;
  /** Within the group of an account, whose slots keep the tiles apart. */
  embedded?: boolean;
};

type TilePlace = Pick<SpaceTileProps, 'standIn' | 'inFolder'>;

type ArrangedTabsProps = SpaceTabsProps & {
  items: SidebarItems;
  move: (id: string, to: ArrangedPlace) => void;
  /** The spaces in no other: they are always there. */
  orphanSpaces: string[];
};

function ArrangedTabs({ items, move, orphanSpaces, scrollRef, embedded }: ArrangedTabsProps) {
  const [opened, setOpened] = useAtom(useOpenedSidebarFolderAtom());
  const { standIns } = useRailGroup();
  const openSpace = useSelectedSpace();
  const openDestination = useOpenDestination();
  const stackRef = useRef<HTMLDivElement>(null);
  const open = useCallback(
    (spaceId: string) => openDestination({ kind: 'space', spaceId }),
    [openDestination]
  );
  const remove = useCallback((spaceId: string) => move(spaceId, { t: 'out' }), [move]);
  useSpaceDrag(stackRef, {
    scrollRef,
    kinds: (target, source) => dropKinds(items, target, source),
    onDrop: (source, target, kind) =>
      move(source, droppedAt(items, target, kind, crypto.randomUUID())),
    onKeyboardMove: (source, direction) => {
      const to = stepped(items, opened, source, direction);
      if (to) move(source, to);
    },
  });

  const tileOf = (spaceId: string, { standIn, inFolder }: TilePlace = {}) => (
    <SpaceTile
      key={standIn ? `kept ${spaceId}` : spaceId}
      spaceId={spaceId}
      open={spaceId === openSpace}
      onOpen={open}
      onRemove={orphanSpaces.includes(spaceId) ? undefined : remove}
      standIn={standIn}
      inFolder={inFolder}
    />
  );
  return (
    <SidebarStack ref={stackRef} className={embedded ? css.SpacesStack : undefined}>
      {items.map((item) => {
        if (typeof item === 'string') {
          return (
            <RailSlot key={item} pin={item}>
              {tileOf(item)}
            </RailSlot>
          );
        }
        const isOpened = opened.has(item.id);
        const toggle = () => setOpened({ type: isOpened ? 'DELETE' : 'PUT', id: item.id });
        return (
          <Fragment key={item.id}>
            <RailSlot>
              {isOpened ? (
                <OpenedFolder folderId={item.id} onToggle={toggle}>
                  {item.content.map((spaceId) => tileOf(spaceId, { inFolder: true }))}
                </OpenedFolder>
              ) : (
                <ClosedFolder
                  folder={item}
                  open={!!openSpace && item.content.includes(openSpace)}
                  onToggle={toggle}
                />
              )}
            </RailSlot>
            {item.content
              .filter((spaceId) => standIns.has(spaceId))
              .map((spaceId) => (
                <RailSlot key={spaceId} pin={spaceId} standIn>
                  {tileOf(spaceId, { standIn: true })}
                </RailSlot>
              ))}
          </Fragment>
        );
      })}
    </SidebarStack>
  );
}

/** The spaces and folders of the open account. */
export const SpaceTabs = memo((props: SpaceTabsProps) => {
  const orphanSpaces = useOrphanSpaces(useRooms(), allRoomsAtom, useAtomValue(roomToParentsAtom));
  const { items, move } = useRailOrder(orphanSpaces);
  // Before it is known where they stand, every space would show, in no order.
  const { known } = useSpacesArrangement(useAccount());
  if (!known || items.length === 0) return null;
  return <ArrangedTabs {...props} items={items} move={move} orphanSpaces={orphanSpaces} />;
});
