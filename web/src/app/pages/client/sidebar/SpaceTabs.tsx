import React, {
  Fragment,
  MouseEventHandler,
  ReactNode,
  RefObject,
  forwardRef,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Box,
  Icon,
  IconButton,
  Icons,
  Line,
  Menu,
  MenuItem,
  RectCords,
  Text,
  config,
  toRem,
} from 'folds';
import { useAtom, useAtomValue } from 'jotai';
import {
  draggable,
  dropTargetForElements,
  monitorForElements,
} from '@atlaskit/pragmatic-drag-and-drop/adapter/element-adapter';
import {
  attachInstruction,
  extractInstruction,
  Instruction,
} from '@atlaskit/pragmatic-drag-and-drop-hitbox/tree-item';
import { autoScrollForElements } from '@atlaskit/pragmatic-drag-and-drop-auto-scroll/element';
import { combine } from '@atlaskit/pragmatic-drag-and-drop/utils/combine';
import { FocusTrap } from 'focus-trap-react';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../../../components/drawer/focusTrap';
import {
  useOrphanSpaces,
  useRecursiveChildScope,
  useSpaceChildren,
} from '../../../state/hooks/roomSelectors';
import { useCommand } from '../../../../backend/hooks';
import { ArrangedPlace, RoomSummary } from '../../../../backend/protocol.gen';
import { useRoomSummary, useRooms } from '../../../hooks/useRooms';
import { MarkAsReadMenuItem } from '../../../components/MarkAsReadMenuItem';
import { aliasOrRoomId } from '../../../state/rooms';
import { roomToParentsAtom } from '../../../state/room/roomToParents';
import { allRoomsAtom } from '../../../state/room-list/roomList';
import { getSpacePath, joinPathComponent } from '../../pathUtils';
import {
  SidebarAvatar,
  SidebarItem,
  SidebarItemBadge,
  SidebarItemTooltip,
  SidebarStack,
  SidebarStackSeparator,
  SidebarFolder,
  SidebarFolderDropTarget,
} from '../../../components/sidebar';
import { useSelectedSpace } from '../../../hooks/router/useSelectedSpace';
import { UnreadBadge, nameWithUnread } from '../../../components/unread-badge';
import { isRoomAlias } from '../../../utils/matrix';
import { RoomAvatar } from '../../../components/room-avatar';
import { nameInitials, randomStr } from '../../../utils/common';
import {
  ISidebarFolder,
  SidebarItems,
  TSidebarItem,
  sidebarItemWithout,
  useSidebarItems,
} from '../../../hooks/useSidebarItems';
import { useArrangeSpaces } from '../../../hooks/useArrangeSpaces';
import { ScreenSize, useScreenSizeContext } from '../../../hooks/useScreenSize';
import { useMenuInDrawer } from '../../../hooks/usePointerInput';
import { useNavToActivePathAtom } from '../../../state/hooks/navToActivePath';
import { useOpenedSidebarFolderAtom } from '../../../state/hooks/openedSidebarFolder';
import { useRoomsUnread } from '../../../state/hooks/unread';
import { roomToUnreadAtom } from '../../../state/room/roomToUnread';
import { copyToClipboard } from '../../../utils/dom';
import { stopPropagation } from '../../../utils/keyboard';
import {
  TouchDropKind,
  liftedDragPreview,
  touchItem,
  touchTarget,
  useTouchDrag,
  useTouchReorder,
} from './touchReorder';
import { getMatrixToRoom } from '../../../plugins/matrix-to';
import { aggregateNotificationUnread } from '../../../hooks/useRoomsNotificationPreferences';
import { mobileOrTablet } from '../../../utils/user-agent';
import { MobileActionMenu } from '../../../components/mobile-action-menu';
import { PopOut } from '../../../components/popout';
import { useOwnPermissions, useRoomDetails } from '../../../hooks/useRoomDetails';
import { useOpenSpaceSettings } from '../../../state/hooks/spaceSettings';
import { InviteUserPrompt } from '../../../components/invite-user-prompt';
import { PinMenuItem, RemoveFromSidebarMenuItem } from './OtherAccountTiles';
import { RailSlot, useRailGroup } from './RailSlot';
import * as railCss from './AccountRail.css';

type SpaceMenuProps = {
  room: RoomSummary;
  requestClose: () => void;
  onUnpin?: (roomId: string) => void;
  mobile?: boolean;
};
const SpaceMenu = forwardRef<HTMLDivElement, SpaceMenuProps>(
  ({ room, requestClose, onUnpin, mobile }, ref) => {
    const rooms = useRooms();
    const command = useCommand();
    const roomToParents = useAtomValue(roomToParentsAtom);
    const permissions = useOwnPermissions(useRoomDetails(room.roomId));
    const canInvite = permissions.action('invite');
    const openSpaceSettings = useOpenSpaceSettings();
    const { pinned, togglePin } = useRailGroup();

    const [invitePrompt, setInvitePrompt] = useState(false);

    const stopMenuPropagation = (evt: React.SyntheticEvent) => {
      if (mobileOrTablet()) {
        evt.stopPropagation();
      }
    };

    const allChild = useSpaceChildren(
      allRoomsAtom,
      room.roomId,
      useRecursiveChildScope(rooms, roomToParents)
    );
    const unread = useRoomsUnread(allChild, roomToUnreadAtom);

    const handleUnpin = () => {
      onUnpin?.(room.roomId);
      requestClose();
    };

    const handleCopyLink = async () => {
      const roomIdOrAlias = aliasOrRoomId(rooms, room.roomId);
      // A link by room ID only works with servers to reach the space through.
      const viaServers = isRoomAlias(roomIdOrAlias)
        ? undefined
        : await command('room.via', { roomId: room.roomId }).catch(() => undefined);
      copyToClipboard(getMatrixToRoom(roomIdOrAlias, viaServers));
      requestClose();
    };

    const handleInvite = () => {
      setInvitePrompt(true);
    };

    const handleRoomSettings = () => {
      openSpaceSettings(room.roomId);
      requestClose();
    };

    return (
      <Menu
        ref={ref}
        style={mobile ? { width: '100%' } : { maxWidth: toRem(160), width: '100vw' }}
        onClick={stopMenuPropagation}
        onPointerDown={stopMenuPropagation}
        onTouchStart={stopMenuPropagation}
      >
        {invitePrompt && (
          <InviteUserPrompt roomId={room.roomId} requestClose={() => setInvitePrompt(false)} />
        )}
        <Box
          direction="Column"
          gap="100"
          style={{ padding: mobile ? config.space.S200 : config.space.S100 }}
        >
          <MarkAsReadMenuItem
            roomIds={allChild}
            requestClose={requestClose}
            size={mobile ? '400' : '300'}
            radii="300"
            disabled={!unread}
          />
          {togglePin && (
            <PinMenuItem
              pinned={pinned.has(room.roomId)}
              size={mobile ? '400' : '300'}
              onClick={() => {
                requestClose();
                togglePin(room.roomId);
              }}
            />
          )}
          {onUnpin && (
            <RemoveFromSidebarMenuItem size={mobile ? '400' : '300'} onClick={handleUnpin} />
          )}
        </Box>
        <Line variant="Surface" size="300" />
        <Box
          direction="Column"
          gap="100"
          style={{ padding: mobile ? config.space.S200 : config.space.S100 }}
        >
          <MenuItem
            onClick={handleInvite}
            variant="Primary"
            fill="None"
            size={mobile ? '400' : '300'}
            after={<Icon size="100" src={Icons.UserPlus} />}
            radii="300"
            aria-pressed={invitePrompt}
            disabled={!canInvite}
          >
            <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
              Invite
            </Text>
          </MenuItem>
          <MenuItem
            onClick={handleCopyLink}
            size={mobile ? '400' : '300'}
            after={<Icon size="100" src={Icons.Link} />}
            radii="300"
          >
            <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
              Copy Link
            </Text>
          </MenuItem>
          <MenuItem
            onClick={handleRoomSettings}
            size={mobile ? '400' : '300'}
            after={<Icon size="100" src={Icons.Setting} />}
            radii="300"
          >
            <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
              Space Settings
            </Text>
          </MenuItem>
        </Box>
      </Menu>
    );
  }
);

type InstructionType = Instruction['type'];
type FolderDraggable = {
  folder: ISidebarFolder;
  spaceId?: string;
  open?: boolean;
};
type SidebarDraggable = string | FolderDraggable;

// Pragmatic's drop targets and monitors are app-global, so a drag that started
// elsewhere (an upload card in the composer, a pinned room) reaches them too.
// Tag the sidebar's own payload and refuse everything else, or a foreign drop
// lights up the tabs and hands the monitor an `undefined` item.
const SIDEBAR_DRAG_TYPE = 'sidebar-item';
const isSidebarDragSource = (data: Record<string, unknown>): boolean =>
  data.type === SIDEBAR_DRAG_TYPE;

/** What the backend calls an item: its space, or else its folder. */
const arrangedIdOf = (item: SidebarDraggable): string =>
  typeof item === 'string' ? item : item.spaceId ?? item.folder.id;
/** Where an item goes that is dropped on `target`. */
const arrangedPlaceOf = (
  target: SidebarDraggable,
  instruction: InstructionType,
  newFolderId: string
): ArrangedPlace => {
  const other = arrangedIdOf(target);
  if (instruction === 'reorder-above') return { t: 'before', other };
  if (instruction === 'reorder-below') return { t: 'after', other };
  return typeof target === 'string'
    ? { t: 'together', other, folder: newFolderId }
    : { t: 'into', folder: target.folder.id };
};

/** The scope of the spaces' touch reordering (`touchReorder`). */
const TOUCH_SCOPE = 'spaces';
/** How a finger names a sidebar item (`touchReorder`). */
const touchKeyOf = (item: SidebarDraggable): string => {
  if (typeof item === 'string') return `s:${item}`;
  if (item.spaceId) return `f:${item.folder.id}/s:${item.spaceId}`;
  return `f:${item.folder.id}`;
};
/** What may be dropped on an item, as its mouse drop target allows. */
const dropKindsOf = (item: SidebarDraggable): TouchDropKind[] =>
  typeof item === 'object' && item.spaceId
    ? ['reorder-above', 'reorder-below']
    : ['reorder-above', 'reorder-below', 'make-child'];

const useDraggableItem = (
  item: SidebarDraggable,
  targetRef: RefObject<HTMLElement | null>,
  onDragging: (item?: SidebarDraggable) => void,
  dragHandleRef?: RefObject<HTMLElement | null>,
  off = false
): boolean => {
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    const target = targetRef.current;
    const dragHandle = dragHandleRef?.current ?? undefined;

    return !target || off
      ? undefined
      : draggable({
          element: target,
          dragHandle,
          getInitialData: () => ({ type: SIDEBAR_DRAG_TYPE, item }),
          onGenerateDragPreview: liftedDragPreview,
          onDragStart: () => {
            setDragging(true);
            onDragging?.(item);
          },
          onDrop: () => {
            setDragging(false);
            onDragging?.(undefined);
          },
        });
  }, [targetRef, dragHandleRef, item, onDragging, off]);

  return dragging;
};

const useDropTarget = (
  item: SidebarDraggable,
  targetRef: RefObject<HTMLElement | null>
): Instruction | undefined => {
  const [dropState, setDropState] = useState<Instruction>();

  useEffect(() => {
    const target = targetRef.current;
    if (!target) return undefined;

    return dropTargetForElements({
      element: target,
      canDrop: ({ source }) => {
        if (!isSidebarDragSource(source.data)) return false;
        const dragItem = source.data.item as SidebarDraggable;
        return dragItem !== item;
      },
      getData: ({ input, element }) => {
        const block: Instruction['type'][] = ['reparent'];
        if (typeof item === 'object' && item.spaceId) block.push('make-child');

        const insData = attachInstruction(
          {},
          {
            input,
            element,
            currentLevel: 0,
            indentPerLevel: 0,
            mode: 'standard',
            block,
          }
        );

        const instruction: Instruction | null = extractInstruction(insData);
        setDropState(instruction ?? undefined);

        return {
          item,
          instructionType: instruction ? instruction.type : undefined,
        };
      },
      onDragLeave: () => setDropState(undefined),
      onDrop: () => setDropState(undefined),
    });
  }, [item, targetRef]);

  return dropState;
};

function useDropTargetInstruction<T extends InstructionType>(
  item: SidebarDraggable,
  targetRef: RefObject<HTMLElement | null>,
  instructionType: T
): T | undefined {
  const [dropState, setDropState] = useState<T>();

  useEffect(() => {
    const target = targetRef.current;
    if (!target) return undefined;

    return dropTargetForElements({
      element: target,
      canDrop: ({ source }) => {
        if (!isSidebarDragSource(source.data)) return false;
        const dragItem = source.data.item as SidebarDraggable;
        return dragItem !== item;
      },
      getData: () => {
        setDropState(instructionType);

        return {
          item,
          instructionType,
        };
      },
      onDragLeave: () => setDropState(undefined),
      onDrop: () => setDropState(undefined),
    });
  }, [item, targetRef, instructionType]);

  return dropState;
}

const useDnDMonitor = (
  scrollRef: RefObject<HTMLElement | null>,
  onDragging: (dragItem?: SidebarDraggable) => void,
  onReorder: (
    draggable: SidebarDraggable,
    container: SidebarDraggable,
    instruction: InstructionType
  ) => void
) => {
  useEffect(() => {
    const scrollElement = scrollRef.current;
    if (!scrollElement) {
      throw Error('Scroll element ref not configured');
    }

    return combine(
      monitorForElements({
        canMonitor: ({ source }) => isSidebarDragSource(source.data),
        onDrop: ({ source, location }) => {
          onDragging(undefined);
          const { dropTargets } = location.current;
          if (dropTargets.length === 0) return;
          const item = source.data.item as SidebarDraggable;
          const containerItem = dropTargets[0].data.item as SidebarDraggable;
          const instructionType = dropTargets[0].data.instructionType as
            | InstructionType
            | undefined;
          if (!instructionType) return;
          onReorder(item, containerItem, instructionType);
        },
      }),
      autoScrollForElements({
        element: scrollElement,
        canScroll: ({ source }) => isSidebarDragSource(source.data),
      })
    );
  }, [scrollRef, onDragging, onReorder]);
};

type SpaceTabProps = {
  spaceId: string;
  selected: boolean;
  onClick: MouseEventHandler<HTMLButtonElement>;
  folder?: ISidebarFolder;
  onDragging: (dragItem?: SidebarDraggable) => void;
  disabled?: boolean;
  onUnpin?: (roomId: string) => void;
  /** A kept space of a folder, shown in its place while collapsed. */
  standIn?: boolean;
};
function SpaceTabView({
  space,
  selected,
  onClick,
  folder,
  onDragging,
  disabled,
  onUnpin,
  standIn,
}: Omit<SpaceTabProps, 'spaceId'> & { space: RoomSummary }) {
  // Collapsed, the group shows only its kept spaces: none is dragged.
  const railGroup = useRailGroup();
  const still = railGroup.collapsed || !!standIn;
  const rooms = useRooms();
  const targetRef = useRef<HTMLButtonElement | null>(null);
  const roomToParents = useAtomValue(roomToParentsAtom);
  const roomToUnread = useAtomValue(roomToUnreadAtom);
  const allChild = useSpaceChildren(
    allRoomsAtom,
    space.roomId,
    useRecursiveChildScope(rooms, roomToParents)
  );
  const unread = aggregateNotificationUnread(allChild, roomToUnread);

  const spaceDraggable: SidebarDraggable = useMemo(
    () =>
      folder
        ? {
            folder,
            spaceId: space.roomId,
          }
        : space.roomId,
    [folder, space]
  );

  const dragging = useDraggableItem(spaceDraggable, targetRef, onDragging, undefined, still);
  const dropState = useDropTarget(spaceDraggable, targetRef);
  const touchKey = touchKeyOf(spaceDraggable);
  const touch = useTouchDrag(TOUCH_SCOPE, touchKey);
  const dropType = still ? undefined : dropState?.type ?? touch.drop;

  const [menuAnchor, setMenuAnchor] = useState<RectCords>();
  const mobileMenu = useMenuInDrawer(menuAnchor);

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

  return (
    <SidebarItem
      as="button"
      type="button"
      active={selected}
      data-id={space.roomId}
      ref={(node) => {
        targetRef.current = node;
      }}
      aria-label={nameWithUnread(space.name, unread)}
      aria-disabled={disabled || touch.lifted}
      data-drag-source={dragging || touch.lifted}
      {...(still ? {} : touchItem(TOUCH_SCOPE, touchKey))}
      data-drop-child={dropType === 'make-child'}
      data-drop-above={dropType === 'reorder-above'}
      data-drop-below={dropType === 'reorder-below'}
      data-inside-folder={!!folder}
      data-pinned-stand-in={standIn || undefined}
      data-pinned={railGroup.pinned.has(space.roomId) || undefined}
      onClick={disabled ? undefined : onClick}
      onContextMenu={handleContextMenu}
    >
      <SidebarItemTooltip tooltip={disabled ? undefined : space.name}>
        {(triggerRef) => (
          <SidebarAvatar ref={triggerRef} size={folder ? '300' : '400'}>
            <RoomAvatar
              roomId={space.roomId}
              src={space.avatarUrl}
              alt={space.name}
              renderFallback={() => (
                <Text size={folder ? 'H6' : 'H4'}>{nameInitials(space.name, 2)}</Text>
              )}
            />
          </SidebarAvatar>
        )}
      </SidebarItemTooltip>
      {unread && (
        <SidebarItemBadge hasCount={unread.total > 0}>
          <UnreadBadge highlight={unread.highlight > 0} count={unread.total} />
        </SidebarItemBadge>
      )}
      {menuAnchor && mobileMenu && (
        <MobileActionMenu open requestClose={() => setMenuAnchor(undefined)}>
          <SpaceMenu
            mobile
            room={space}
            requestClose={() => setMenuAnchor(undefined)}
            onUnpin={onUnpin}
          />
        </MobileActionMenu>
      )}
      {menuAnchor && !mobileMenu && (
        <PopOut
          anchor={menuAnchor}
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
              <SpaceMenu
                room={space}
                requestClose={() => setMenuAnchor(undefined)}
                onUnpin={onUnpin}
              />
            </FocusTrap>
          }
        />
      )}
    </SidebarItem>
  );
}

/** One space in the sidebar. It follows the space: a rename shows at once. */
function SpaceTab({ spaceId, ...props }: SpaceTabProps) {
  const space = useRoomSummary(spaceId);
  if (!space) return null;
  return <SpaceTabView space={space} {...props} />;
}

type OpenedSpaceFolderProps = {
  folder: ISidebarFolder;
  onClose: MouseEventHandler<HTMLButtonElement>;
  children?: ReactNode;
};
function OpenedSpaceFolder({ folder, onClose, children }: OpenedSpaceFolderProps) {
  const aboveTargetRef = useRef<HTMLDivElement>(null);
  const belowTargetRef = useRef<HTMLDivElement>(null);

  const spaceDraggable: SidebarDraggable = useMemo(() => ({ folder, open: true }), [folder]);

  const orderAbove = useDropTargetInstruction(spaceDraggable, aboveTargetRef, 'reorder-above');
  const orderBelow = useDropTargetInstruction(spaceDraggable, belowTargetRef, 'reorder-below');
  const touchAbove = useTouchDrag(TOUCH_SCOPE, `o:${folder.id}:above`).drop;
  const touchBelow = useTouchDrag(TOUCH_SCOPE, `o:${folder.id}:below`).drop;

  return (
    <SidebarFolder
      state="Open"
      data-drop-above={orderAbove === 'reorder-above' || touchAbove === 'reorder-above'}
      data-drop-below={orderBelow === 'reorder-below' || touchBelow === 'reorder-below'}
    >
      <SidebarFolderDropTarget
        ref={aboveTargetRef}
        position="Top"
        {...touchTarget(TOUCH_SCOPE, `o:${folder.id}:above`)}
      />
      <SidebarAvatar size="300">
        <IconButton
          data-id={folder.id}
          size="300"
          variant="Background"
          onClick={onClose}
          aria-label="Close folder"
        >
          <Icon size="400" src={Icons.ChevronTop} filled />
        </IconButton>
      </SidebarAvatar>
      {children}
      <SidebarFolderDropTarget
        ref={belowTargetRef}
        position="Bottom"
        {...touchTarget(TOUCH_SCOPE, `o:${folder.id}:below`)}
      />
    </SidebarFolder>
  );
}

type ClosedSpaceFolderProps = {
  folder: ISidebarFolder;
  selected: boolean;
  onOpen: MouseEventHandler<HTMLButtonElement>;
  onDragging: (dragItem?: SidebarDraggable) => void;
  disabled?: boolean;
};
function ClosedSpaceFolder({
  folder,
  selected,
  onOpen,
  onDragging,
  disabled,
}: ClosedSpaceFolderProps) {
  const rooms = useRooms();
  const handlerRef = useRef<HTMLButtonElement | null>(null);
  const roomToUnread = useAtomValue(roomToUnreadAtom);
  const unread = aggregateNotificationUnread(folder.content, roomToUnread);

  const spaceDraggable: FolderDraggable = useMemo(() => ({ folder }), [folder]);
  const dragging = useDraggableItem(spaceDraggable, handlerRef, onDragging);
  const dropState = useDropTarget(spaceDraggable, handlerRef);
  const touchKey = touchKeyOf(spaceDraggable);
  const touch = useTouchDrag(TOUCH_SCOPE, touchKey);
  const dropType = dropState?.type ?? touch.drop;

  const tooltipName =
    folder.name ?? folder.content.map((i) => rooms.get(i)?.name ?? '').join(', ') ?? 'Unnamed';

  return (
    <SidebarItem
      as="button"
      type="button"
      active={selected}
      data-id={folder.id}
      ref={(node) => {
        handlerRef.current = node;
      }}
      aria-label={nameWithUnread(tooltipName, unread)}
      aria-disabled={disabled || touch.lifted}
      data-drag-source={dragging || touch.lifted}
      {...touchItem(TOUCH_SCOPE, touchKey)}
      data-drop-child={dropType === 'make-child'}
      data-drop-above={dropType === 'reorder-above'}
      data-drop-below={dropType === 'reorder-below'}
      onClick={disabled ? undefined : onOpen}
    >
      <SidebarItemTooltip tooltip={disabled ? undefined : tooltipName}>
        {(tooltipRef) => (
          <SidebarFolder ref={tooltipRef}>
            {folder.content.map((sId) => {
              const space = rooms.get(sId);
              if (!space) return null;

              return (
                <SidebarAvatar key={sId} size="200" radii="300">
                  <RoomAvatar
                    roomId={space.roomId}
                    src={space.avatarUrl}
                    alt={space.name}
                    renderFallback={() => (
                      <Text size="Inherit">
                        <b>{nameInitials(space.name, 2)}</b>
                      </Text>
                    )}
                  />
                </SidebarAvatar>
              );
            })}
          </SidebarFolder>
        )}
      </SidebarItemTooltip>
      {unread && (
        <SidebarItemBadge hasCount={unread.total > 0}>
          <UnreadBadge highlight={unread.highlight > 0} count={unread.total} />
        </SidebarItemBadge>
      )}
    </SidebarItem>
  );
}

type SpaceTabsProps = {
  scrollRef: RefObject<HTMLDivElement | null>;
  /** Inside an account's group on the rail: no separator above. */
  embedded?: boolean;
};
export function SpaceTabs({ scrollRef, embedded }: SpaceTabsProps) {
  const navigate = useNavigate();
  const rooms = useRooms();
  const screenSize = useScreenSizeContext();
  const roomToParents = useAtomValue(roomToParentsAtom);
  const orphanSpaces = useOrphanSpaces(rooms, allRoomsAtom, roomToParents);

  const [sidebarItems, localEchoSidebarItem] = useSidebarItems(orphanSpaces);
  const arrangeSpaces = useArrangeSpaces(orphanSpaces);
  // Shows what a move makes of the arrangement at once, and has it made.
  const moveItem = useCallback(
    (item: string, to: ArrangedPlace, shown: SidebarItems) => {
      localEchoSidebarItem(shown);
      arrangeSpaces(item, to).then((made) => {
        if (!made) localEchoSidebarItem(sidebarItems);
      });
    },
    [arrangeSpaces, localEchoSidebarItem, sidebarItems]
  );
  const navToActivePath = useAtomValue(useNavToActivePathAtom());
  const [openedFolder, setOpenedFolder] = useAtom(useOpenedSidebarFolderAtom());
  const [draggingItem, setDraggingItem] = useState<SidebarDraggable>();

  const reorder = useCallback(
    (item: SidebarDraggable, containerItem: SidebarDraggable, instructionType: InstructionType) => {
      const newItems: SidebarItems = [];
      const newFolderId = randomStr();

      const matchDest = (sI: TSidebarItem, dI: SidebarDraggable): boolean => {
        if (typeof sI === 'string' && typeof dI === 'string') {
          return sI === dI;
        }
        if (typeof sI === 'object' && typeof dI === 'object') {
          return sI.id === dI.folder.id;
        }
        return false;
      };
      const itemAsFolderContent = (i: SidebarDraggable): string[] => {
        if (typeof i === 'string') {
          return [i];
        }
        if (i.spaceId) {
          return [i.spaceId];
        }
        return [...i.folder.content];
      };

      sidebarItems.forEach((i) => {
        const sameFolders =
          typeof item === 'object' &&
          typeof containerItem === 'object' &&
          item.folder.id === containerItem.folder.id;

        // remove draggable space from current position or folder
        if (!sameFolders && matchDest(i, item)) {
          if (typeof item === 'object' && item.spaceId) {
            const folderContent = item.folder.content.filter((s) => s !== item.spaceId);
            if (folderContent.length === 0) {
              // remove open state from local storage
              setOpenedFolder({ type: 'DELETE', id: item.folder.id });
              return;
            }
            newItems.push({
              ...item.folder,
              content: folderContent,
            });
          }
          return;
        }
        if (matchDest(i, containerItem)) {
          // we can make child only if
          // container item is space or closed folder
          if (instructionType === 'make-child') {
            const child: string[] = itemAsFolderContent(item);
            if (typeof containerItem === 'string') {
              const folder: ISidebarFolder = {
                id: newFolderId,
                content: [containerItem].concat(child),
              };
              newItems.push(folder);
              return;
            }
            newItems.push({
              ...containerItem.folder,
              content: containerItem.folder.content.concat(child),
            });
            return;
          }

          // drop inside opened folder
          // or reordering inside same folder
          if (typeof containerItem === 'object' && containerItem.spaceId) {
            const child = itemAsFolderContent(item);
            const newContent: string[] = [];
            containerItem.folder.content
              .filter((sId) => !child.includes(sId))
              .forEach((sId) => {
                if (sId === containerItem.spaceId) {
                  if (instructionType === 'reorder-below') {
                    newContent.push(sId, ...child);
                  }
                  if (instructionType === 'reorder-above') {
                    newContent.push(...child, sId);
                  }
                  return;
                }
                newContent.push(sId);
              });
            const folder = {
              ...containerItem.folder,
              content: newContent,
            };

            newItems.push(folder);
            return;
          }

          // drop above or below space or closed/opened folder
          if (typeof item === 'string') {
            if (instructionType === 'reorder-below') newItems.push(i);
            newItems.push(item);
            if (instructionType === 'reorder-above') newItems.push(i);
          } else if (item.spaceId) {
            if (instructionType === 'reorder-above') {
              newItems.push(item.spaceId);
            }
            if (sameFolders && typeof i === 'object') {
              // remove from folder if placing around itself
              const newI = { ...i, content: i.content.filter((sId) => sId !== item.spaceId) };
              if (newI.content.length > 0) newItems.push(newI);
            } else {
              newItems.push(i);
            }
            if (instructionType === 'reorder-below') {
              newItems.push(item.spaceId);
            }
          } else {
            if (instructionType === 'reorder-below') newItems.push(i);
            newItems.push(item.folder);
            if (instructionType === 'reorder-above') newItems.push(i);
          }
          return;
        }
        newItems.push(i);
      });

      moveItem(
        arrangedIdOf(item),
        arrangedPlaceOf(containerItem, instructionType, newFolderId),
        newItems
      );
    },
    [sidebarItems, setOpenedFolder, moveItem]
  );
  useDnDMonitor(scrollRef, setDraggingItem, reorder);

  // The same moves by touch and pen, and by keyboard: every item by the key
  // a finger names it by, with what may be dropped on it.
  const touchPlaces = useMemo(() => {
    const places = new Map<string, { item: SidebarDraggable; kinds: TouchDropKind[] }>();
    const add = (item: SidebarDraggable) =>
      places.set(touchKeyOf(item), { item, kinds: dropKindsOf(item) });
    sidebarItems.forEach((entry) => {
      if (typeof entry === 'string') {
        add(entry);
        return;
      }
      add({ folder: entry });
      entry.content.forEach((spaceId) => add({ folder: entry, spaceId }));
      const open = { folder: entry, open: true };
      places.set(`o:${entry.id}:above`, { item: open, kinds: ['reorder-above'] });
      places.set(`o:${entry.id}:below`, { item: open, kinds: ['reorder-below'] });
    });
    return places;
  }, [sidebarItems]);
  useTouchReorder({
    scope: TOUCH_SCOPE,
    scrollRef,
    kinds: (target, source) => {
      const place = touchPlaces.get(target);
      const moved = touchPlaces.get(source);
      if (!place || !moved || place.item === moved.item) return [];
      return place.kinds;
    },
    onDrop: (source, target, kind) => {
      const moved = touchPlaces.get(source)?.item;
      const place = touchPlaces.get(target)?.item;
      if (moved && place && moved !== place) reorder(moved, place, kind);
    },
    onKeyboardMove: (source, direction) => {
      const keys = Array.from(
        scrollRef.current?.querySelectorAll<HTMLElement>(`[data-touch-reorder="${TOUCH_SCOPE}"]`) ??
          []
      ).map((element) => element.dataset.touchKey ?? '');
      const at = keys.indexOf(source);
      const next = keys[direction === 'up' ? at - 1 : at + 1];
      const moved = touchPlaces.get(source)?.item;
      const place = next ? touchPlaces.get(next)?.item : undefined;
      if (at < 0 || !moved || !place) return;
      reorder(moved, place, direction === 'up' ? 'reorder-above' : 'reorder-below');
    },
  });

  const selectedSpaceId = useSelectedSpace();
  const { standIns } = useRailGroup();

  const handleSpaceClick: MouseEventHandler<HTMLButtonElement> = (evt) => {
    const target = evt.currentTarget;
    const targetSpaceId = target.getAttribute('data-id');
    if (!targetSpaceId) return;

    const spacePath = getSpacePath(aliasOrRoomId(rooms, targetSpaceId));
    if (screenSize === ScreenSize.Mobile) {
      navigate(spacePath);
      return;
    }

    const activePath = navToActivePath.get(targetSpaceId);
    if (activePath && activePath.pathname.startsWith(spacePath)) {
      navigate(joinPathComponent(activePath));
      return;
    }

    navigate(spacePath);
  };

  const handleFolderToggle: MouseEventHandler<HTMLButtonElement> = (evt) => {
    const target = evt.currentTarget;
    const targetFolderId = target.getAttribute('data-id');
    if (!targetFolderId) return;

    setOpenedFolder({
      type: openedFolder.has(targetFolderId) ? 'DELETE' : 'PUT',
      id: targetFolderId,
    });
  };

  const handleUnpin = useCallback(
    (roomId: string) => {
      if (orphanSpaces.includes(roomId)) return;
      moveItem(roomId, { t: 'out' }, sidebarItemWithout(sidebarItems, roomId));
    },
    [sidebarItems, orphanSpaces, moveItem]
  );

  if (sidebarItems.length === 0) return null;
  return (
    <>
      {!embedded && <SidebarStackSeparator />}
      <SidebarStack className={embedded ? railCss.SpacesStack : undefined}>
        {sidebarItems.map((item) => {
          if (typeof item === 'object') {
            const folder = openedFolder.has(item.id) ? (
              <OpenedSpaceFolder folder={item} onClose={handleFolderToggle}>
                {item.content.map((sId) => (
                  <SpaceTab
                    key={sId}
                    spaceId={sId}
                    selected={sId === selectedSpaceId}
                    onClick={handleSpaceClick}
                    folder={item}
                    onDragging={setDraggingItem}
                    disabled={
                      typeof draggingItem === 'object' ? draggingItem.spaceId === sId : false
                    }
                    onUnpin={orphanSpaces.includes(sId) ? undefined : handleUnpin}
                  />
                ))}
              </OpenedSpaceFolder>
            ) : (
              <ClosedSpaceFolder
                folder={item}
                selected={!!selectedSpaceId && item.content.includes(selectedSpaceId)}
                onOpen={handleFolderToggle}
                onDragging={setDraggingItem}
                disabled={
                  typeof draggingItem === 'object' ? draggingItem.folder.id === item.id : false
                }
              />
            );
            // Its kept spaces stand in for it while the group is collapsed.
            return (
              <Fragment key={item.id}>
                <RailSlot>{folder}</RailSlot>
                {item.content
                  .filter((sId) => standIns.has(sId))
                  .map((sId) => (
                    <RailSlot key={sId} pin={sId} standIn>
                      <SpaceTab
                        spaceId={sId}
                        selected={sId === selectedSpaceId}
                        onClick={handleSpaceClick}
                        onDragging={setDraggingItem}
                        onUnpin={orphanSpaces.includes(sId) ? undefined : handleUnpin}
                        standIn
                      />
                    </RailSlot>
                  ))}
              </Fragment>
            );
          }

          return (
            <RailSlot key={item} pin={item}>
              <SpaceTab
                spaceId={item}
                selected={item === selectedSpaceId}
                onClick={handleSpaceClick}
                onDragging={setDraggingItem}
                disabled={typeof draggingItem === 'string' ? draggingItem === item : false}
                onUnpin={orphanSpaces.includes(item) ? undefined : handleUnpin}
              />
            </RailSlot>
          );
        })}
      </SidebarStack>
    </>
  );
}
