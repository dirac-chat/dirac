import React, { forwardRef, MouseEventHandler, useEffect, useMemo } from 'react';
import { Box, config, Text } from 'folds';
import {
  GetJoinedRoom,
  HierarchyItem,
  HierarchyItemRoom,
  HierarchyItemSpace,
  HierarchyRoom,
  useFetchSpaceHierarchyLevel,
} from '../../hooks/useSpaceHierarchy';
import { RoomPermissionsAPI } from '../../hooks/useRoomPermissions';
import { useAccount } from '../../../backend/hooks';
import { BackendError } from '../../../backend/client';
import { SpaceItemCard } from './SpaceItem';
import { AfterItemDropTarget, CanDropCallback } from './DnD';
import { HierarchyItemMenu } from './HierarchyItemMenu';
import { RoomItemCard } from './RoomItem';
import { RoomType, StateEvent } from '../../../types/matrix/room';
import { SequenceCard } from '../../components/sequence-card';
import { DropFailure, DropFailureNotice, isDroppedAfter } from './DropFailure';

type SpaceHierarchyProps = {
  summary: HierarchyRoom | undefined;
  spaceItem: HierarchyItemSpace;
  roomItems?: HierarchyItemRoom[];
  allJoinedRooms: Set<string>;
  mDirects: Set<string>;
  roomsPermissions: Map<string, RoomPermissionsAPI>;
  categoryId: string;
  closed: boolean;
  handleClose: MouseEventHandler<HTMLButtonElement>;
  draggingItem?: HierarchyItem;
  onDragging: (item?: HierarchyItem) => void;
  canDrop: CanDropCallback;
  disabledReorder?: boolean;
  nextSpaceId?: string;
  getRoom: GetJoinedRoom;
  pinned: boolean;
  togglePinToSidebar: (roomId: string) => void;
  onSpacesFound: (spaceItems: HierarchyRoom[]) => void;
  onOpenRoom: MouseEventHandler<HTMLButtonElement>;
  dropFailure?: DropFailure;
};
export const SpaceHierarchy = forwardRef<HTMLDivElement, SpaceHierarchyProps>(
  (
    {
      summary,
      spaceItem,
      roomItems,
      allJoinedRooms,
      mDirects,
      roomsPermissions,
      categoryId,
      closed,
      handleClose,
      draggingItem,
      onDragging,
      canDrop,
      disabledReorder,
      nextSpaceId,
      getRoom,
      pinned,
      togglePinToSidebar,
      onOpenRoom,
      onSpacesFound,
      dropFailure,
    },
    ref
  ) => {
    const userId = useAccount();

    const { fetching, error, rooms } = useFetchSpaceHierarchyLevel(spaceItem.roomId, true);

    const subspaces = useMemo(() => {
      const s: Map<string, HierarchyRoom> = new Map();
      rooms.forEach((r) => {
        if (r.room_type === RoomType.Space) {
          s.set(r.room_id, r);
        }
      });
      return s;
    }, [rooms]);

    const spacePermissions = roomsPermissions.get(spaceItem.roomId);

    const draggingSpace =
      draggingItem?.roomId === spaceItem.roomId && draggingItem.parentId === spaceItem.parentId;

    const { parentId } = spaceItem;
    const parentPermissions = parentId ? roomsPermissions.get(parentId) : undefined;

    useEffect(() => {
      onSpacesFound(Array.from(subspaces.values()));
    }, [subspaces, onSpacesFound]);

    let childItems = roomItems?.filter((i) => !subspaces.has(i.roomId));
    if (!spacePermissions?.stateEvent(StateEvent.SpaceChild, userId)) {
      // hide unknown rooms for normal user
      childItems = childItems?.filter((i) => {
        const forbidden = error instanceof BackendError ? error.errcode === 'M_FORBIDDEN' : false;
        const inaccessibleRoom = !rooms.get(i.roomId) && !fetching && (error ? forbidden : true);
        return !inaccessibleRoom;
      });
    }

    return (
      <Box direction="Column" gap="100" ref={ref}>
        <SpaceItemCard
          data-testid="lobby-space"
          data-lobby-id={spaceItem.roomId}
          summary={rooms.get(spaceItem.roomId) ?? summary}
          loading={fetching}
          item={spaceItem}
          joined={allJoinedRooms.has(spaceItem.roomId)}
          categoryId={categoryId}
          closed={closed}
          handleClose={handleClose}
          getRoom={getRoom}
          canEditChild={!!spacePermissions?.stateEvent(StateEvent.SpaceChild, userId)}
          canReorder={
            !disabledReorder && parentPermissions
              ? parentPermissions.stateEvent(StateEvent.SpaceChild, userId)
              : false
          }
          options={
            parentId &&
            parentPermissions && (
              <HierarchyItemMenu
                item={{ ...spaceItem, parentId }}
                joined={allJoinedRooms.has(spaceItem.roomId)}
                canEditChild={!!parentPermissions?.stateEvent(StateEvent.SpaceChild, userId)}
                pinned={pinned}
                onTogglePin={togglePinToSidebar}
              />
            )
          }
          after={
            <AfterItemDropTarget
              item={spaceItem}
              nextRoomId={closed ? nextSpaceId : childItems?.[0]?.roomId}
              afterSpace
              canDrop={canDrop}
            />
          }
          onDragging={onDragging}
          data-dragging={draggingSpace}
        />
        {isDroppedAfter(dropFailure, spaceItem) && <DropFailureNotice failure={dropFailure} />}
        {childItems && childItems.length > 0 ? (
          <Box direction="Column" gap="100">
            {childItems.map((roomItem, index) => {
              const roomSummary = rooms.get(roomItem.roomId);

              const lastItem = index === childItems.length;
              const nextRoomId = lastItem ? nextSpaceId : childItems[index + 1]?.roomId;

              const roomDragging =
                draggingItem?.roomId === roomItem.roomId &&
                draggingItem.parentId === roomItem.parentId;

              return (
                <React.Fragment key={roomItem.roomId}>
                  <RoomItemCard
                    data-testid="lobby-room"
                    data-lobby-id={roomItem.roomId}
                    item={roomItem}
                    loading={fetching}
                    error={error}
                    summary={roomSummary}
                    dm={mDirects.has(roomItem.roomId)}
                    onOpen={onOpenRoom}
                    getRoom={getRoom}
                    canReorder={
                      !!spacePermissions?.stateEvent(StateEvent.SpaceChild, userId) &&
                      !disabledReorder
                    }
                    options={
                      <HierarchyItemMenu
                        item={roomItem}
                        joined={allJoinedRooms.has(roomItem.roomId)}
                        canEditChild={!!spacePermissions?.stateEvent(StateEvent.SpaceChild, userId)}
                      />
                    }
                    after={
                      <AfterItemDropTarget
                        item={roomItem}
                        nextRoomId={nextRoomId}
                        canDrop={canDrop}
                      />
                    }
                    data-dragging={roomDragging}
                    onDragging={onDragging}
                  />
                  {isDroppedAfter(dropFailure, roomItem) && (
                    <DropFailureNotice failure={dropFailure} />
                  )}
                </React.Fragment>
              );
            })}
          </Box>
        ) : (
          childItems && (
            <SequenceCard variant="SurfaceVariant" gap="300" alignItems="Center">
              <Box
                grow="Yes"
                style={{
                  padding: config.space.S700,
                }}
                direction="Column"
                alignItems="Center"
                justifyContent="Center"
                gap="100"
              >
                <Text size="H5" align="Center">
                  No Rooms
                </Text>
                <Text align="Center" size="T300" priority="300">
                  This space does not contains rooms yet.
                </Text>
              </Box>
            </SequenceCard>
          )
        )}
      </Box>
    );
  }
);
