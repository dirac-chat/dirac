import React, {
  MouseEventHandler,
  RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { autoScrollForElements } from '@atlaskit/pragmatic-drag-and-drop-auto-scroll/element';
import { combine } from '@atlaskit/pragmatic-drag-and-drop/utils/combine';
import {
  draggable,
  dropTargetForElements,
  monitorForElements,
} from '@atlaskit/pragmatic-drag-and-drop/adapter/element-adapter';
import { attachClosestEdge } from '@atlaskit/pragmatic-drag-and-drop-hitbox/closest-edge/attach-closest-edge';
import { extractClosestEdge } from '@atlaskit/pragmatic-drag-and-drop-hitbox/closest-edge/extract-closest-edge';
import { NavCategory, NavCategoryHeader } from '../../components/nav';
import { AsyncStatus, useAsyncCallback } from '../../hooks/useAsyncCallback';
import { usePinnedRoomsActions } from '../../hooks/usePinnedRooms';
import { useRooms } from '../../hooks/useRooms';
import { RoomNotificationMode } from '../../hooks/useRoomsNotificationPreferences';
import { RoomNavCategoryButton } from './RoomNavCategoryButton';
import { RoomNavItem } from './RoomNavItem';
import * as css from './PinnedRoomsCategory.css';

type DragData = {
  type: 'pinned-room';
  roomId: string;
};

type RowDropData = {
  type: 'pinned-row';
  roomId: string;
  index: number;
};

type DragSession = {
  roomId: string;
  fullOrder: string[];
  visibleOrder: string[];
};

type HoverState = {
  roomId: string;
  closestEdge: 'top' | 'bottom';
};

type PinnedRoomsCategoryProps = {
  allPinnedRoomIds: string[];
  roomIds: string[];
  visibleRoomIds: string[];
  selectedRoomId?: string;
  categoryId: string;
  closed: boolean;
  onCategoryClick: MouseEventHandler<HTMLButtonElement>;
  scrollRef: RefObject<HTMLElement | null>;
  getLinkPath: (roomId: string) => string;
  getNotificationMode: (roomId: string) => RoomNotificationMode | undefined;
  showAvatar?: (roomId: string) => boolean;
  direct?: (roomId: string) => boolean;
};

const replaceSubsetOrder = (
  allRoomIds: string[],
  subsetIds: Set<string>,
  reorderedSubset: string[]
): string[] => {
  const queue = [...reorderedSubset];

  return allRoomIds.map((roomId) => (subsetIds.has(roomId) ? (queue.shift() as string) : roomId));
};

const reorderListWithEdge = <T,>({
  list,
  startIndex,
  indexOfTarget,
  closestEdgeOfTarget,
}: {
  list: T[];
  startIndex: number;
  indexOfTarget: number;
  closestEdgeOfTarget: 'top' | 'bottom' | null;
}): T[] => {
  const result = [...list];
  const [moved] = result.splice(startIndex, 1);
  if (moved === undefined) return list;

  const shiftedTarget = startIndex < indexOfTarget ? indexOfTarget - 1 : indexOfTarget;
  const insertIndex = closestEdgeOfTarget === 'bottom' ? shiftedTarget + 1 : shiftedTarget;

  result.splice(insertIndex, 0, moved);
  return result;
};

type PlaceholderProps = {
  active: boolean;
};
function Placeholder({ active }: PlaceholderProps) {
  return (
    <div className={`${css.Gap} ${active ? css.GapActive : ''}`}>
      {active && <div className={css.Placeholder} />}
    </div>
  );
}

type RowProps = {
  roomId: string;
  index: number;
  selected: boolean;
  linkPath: string;
  notificationMode?: RoomNotificationMode;
  showAvatar: boolean;
  direct: boolean;
  disabled: boolean;
  onDragStart: (roomId: string) => void;
  onHoverChange: (hover?: HoverState) => void;
};
function PinnedRoomRow({
  roomId,
  index,
  selected,
  linkPath,
  notificationMode,
  showAvatar,
  direct,
  disabled,
  onDragStart,
  onHoverChange,
}: RowProps) {
  const targetRef = useRef<HTMLDivElement>(null);
  const dragHandleRef = useRef<HTMLElement>(null);

  useEffect(() => {
    const target = targetRef.current;
    const dragHandle = dragHandleRef.current;
    if (!target || !dragHandle || disabled) return undefined;

    return draggable({
      element: target,
      dragHandle,
      getInitialData: (): DragData => ({
        type: 'pinned-room',
        roomId,
      }),
      onDragStart: () => onDragStart(roomId),
    });
  }, [disabled, onDragStart, roomId]);

  useEffect(() => {
    const target = targetRef.current;
    if (!target || disabled) return undefined;

    return dropTargetForElements({
      element: target,
      canDrop: ({ source }) => {
        const data = source.data as DragData;
        return data.type === 'pinned-room' && data.roomId !== roomId;
      },
      getData: ({ input, element }) => {
        const data = attachClosestEdge(
          {
            type: 'pinned-row',
            roomId,
            index,
          },
          {
            input,
            element,
            allowedEdges: ['top', 'bottom'],
          }
        );
        const closestEdge = extractClosestEdge(data);

        if (closestEdge === 'top' || closestEdge === 'bottom') {
          onHoverChange({
            roomId,
            closestEdge,
          });
        }

        return data;
      },
    });
  }, [disabled, index, onHoverChange, roomId]);

  return (
    <div ref={targetRef}>
      <RoomNavItem
        roomId={roomId}
        selected={selected}
        showAvatar={showAvatar}
        direct={direct}
        linkPath={linkPath}
        notificationMode={notificationMode}
        dragHandleRef={dragHandleRef}
      />
    </div>
  );
}

export function PinnedRoomsCategory({
  allPinnedRoomIds,
  roomIds,
  visibleRoomIds,
  selectedRoomId,
  categoryId,
  closed,
  onCategoryClick,
  scrollRef,
  getLinkPath,
  getNotificationMode,
  showAvatar,
  direct,
}: PinnedRoomsCategoryProps) {
  const rooms = useRooms();
  const { setPinnedRooms } = usePinnedRoomsActions();
  const [dragSession, setDragSession] = useState<DragSession>();
  const dragSessionRef = useRef<DragSession>(undefined);
  const [hoverState, setHoverState] = useState<HoverState>();
  const hoverStateRef = useRef<HoverState>(undefined);
  const [reorderState, reorderPinnedRooms] = useAsyncCallback<void, Error, [string[]]>(
    useCallback(
      async (nextPinnedRooms) => {
        await setPinnedRooms(nextPinnedRooms);
      },
      [setPinnedRooms]
    )
  );

  useEffect(() => {
    dragSessionRef.current = dragSession;
  }, [dragSession]);
  useEffect(() => {
    hoverStateRef.current = hoverState;
  }, [hoverState]);

  const canReorder =
    !closed && visibleRoomIds.length > 1 && reorderState.status !== AsyncStatus.Loading;

  const placeholderIndex = useMemo(() => {
    if (!dragSession) return undefined;

    if (!hoverState) {
      return dragSession.visibleOrder.indexOf(dragSession.roomId);
    }

    const startIndex = dragSession.visibleOrder.indexOf(dragSession.roomId);
    const indexOfTarget = dragSession.visibleOrder.indexOf(hoverState.roomId);
    if (startIndex < 0 || indexOfTarget < 0) return undefined;

    return reorderListWithEdge({
      list: dragSession.visibleOrder,
      startIndex,
      indexOfTarget,
      closestEdgeOfTarget: hoverState.closestEdge,
    }).indexOf(dragSession.roomId);
  }, [dragSession, hoverState]);

  const displayRoomIds = useMemo(() => {
    if (!dragSession) return visibleRoomIds;
    return dragSession.visibleOrder.filter((roomId) => roomId !== dragSession.roomId);
  }, [dragSession, visibleRoomIds]);

  useEffect(() => {
    const scrollElement = scrollRef.current;
    if (!scrollElement) return undefined;

    return combine(
      monitorForElements({
        canMonitor: ({ source }) => (source.data as DragData).type === 'pinned-room',
        onDrop: ({ source, location }) => {
          const data = source.data as DragData;
          const currentSession =
            dragSessionRef.current && dragSessionRef.current.roomId === data.roomId
              ? dragSessionRef.current
              : undefined;
          const dropTarget = location.current.dropTargets[0];
          const currentHover = hoverStateRef.current;

          setDragSession(undefined);
          setHoverState(undefined);

          if (!currentSession) return;

          let dropData: RowDropData | undefined;
          if (dropTarget && (dropTarget.data as RowDropData).type === 'pinned-row') {
            dropData = dropTarget.data as RowDropData;
          } else if (currentHover) {
            dropData = {
              type: 'pinned-row',
              roomId: currentHover.roomId,
              index: currentSession.visibleOrder.indexOf(currentHover.roomId),
            };
          }
          const closestEdge =
            dropTarget && (dropTarget.data as RowDropData).type === 'pinned-row'
              ? extractClosestEdge(dropTarget.data)
              : currentHover?.closestEdge ?? null;
          if (!dropData) return;

          const startIndex = currentSession.visibleOrder.indexOf(currentSession.roomId);
          const indexOfTarget = currentSession.visibleOrder.indexOf(dropData.roomId);
          if (startIndex < 0 || indexOfTarget < 0) return;

          const nextVisibleOrder = reorderListWithEdge({
            list: currentSession.visibleOrder,
            startIndex,
            indexOfTarget,
            closestEdgeOfTarget: closestEdge as 'top' | 'bottom' | null,
          });

          if (
            nextVisibleOrder.length === currentSession.visibleOrder.length &&
            nextVisibleOrder.every((roomId, index) => roomId === currentSession.visibleOrder[index])
          ) {
            return;
          }

          const nextPinnedRooms = replaceSubsetOrder(
            currentSession.fullOrder,
            new Set(currentSession.visibleOrder),
            nextVisibleOrder
          );

          reorderPinnedRooms(nextPinnedRooms).catch(() => undefined);
        },
      }),
      autoScrollForElements({
        element: scrollElement,
      })
    );
  }, [reorderPinnedRooms, scrollRef]);

  const handleDragStart = useCallback(
    (roomId: string) => {
      if (!canReorder) return;

      setDragSession({
        roomId,
        fullOrder: allPinnedRoomIds,
        visibleOrder: visibleRoomIds,
      });
      setHoverState(undefined);
    },
    [allPinnedRoomIds, canReorder, visibleRoomIds]
  );

  const handleHoverChange = useCallback((hover?: HoverState) => {
    setHoverState(hover);
  }, []);

  if (roomIds.length === 0) return null;

  return (
    <NavCategory>
      <NavCategoryHeader>
        <RoomNavCategoryButton
          closed={closed}
          data-category-id={categoryId}
          onClick={onCategoryClick}
        >
          Pinned
        </RoomNavCategoryButton>
      </NavCategoryHeader>
      {displayRoomIds.map((roomId, index) => {
        if (!rooms.get(roomId)) return null;

        return (
          <React.Fragment key={roomId}>
            <Placeholder active={placeholderIndex === index} />
            <PinnedRoomRow
              roomId={roomId}
              index={index}
              selected={selectedRoomId === roomId}
              linkPath={getLinkPath(roomId)}
              notificationMode={getNotificationMode(roomId)}
              showAvatar={showAvatar?.(roomId) ?? false}
              direct={direct?.(roomId) ?? false}
              disabled={!canReorder}
              onDragStart={handleDragStart}
              onHoverChange={handleHoverChange}
            />
          </React.Fragment>
        );
      })}
      <Placeholder active={placeholderIndex === displayRoomIds.length} />
    </NavCategory>
  );
}
