import { RefObject, useEffect, useEffectEvent, useState } from 'react';
import { combine } from '@atlaskit/pragmatic-drag-and-drop/combine';
import {
  draggable,
  dropTargetForElements,
} from '@atlaskit/pragmatic-drag-and-drop/element/adapter';
import {
  attachClosestEdge,
  extractClosestEdge,
} from '@atlaskit/pragmatic-drag-and-drop-hitbox/closest-edge';
import {
  UPLOAD_ITEM_DRAG_TYPE,
  isUploadItemDragData,
  reorderIndex,
  type UploadItemDragData,
} from './reorder';

type CardDragOptions = {
  cardRef: RefObject<HTMLElement | null>;
  handleRef: RefObject<HTMLElement | null>;
  id: string;
  index: number;
  canMove: boolean;
  onMove: (id: string, index: number) => void;
};

/** Lets a card be dragged by its handle, and others be dropped above or below it. */
export const useCardDrag = ({
  cardRef,
  handleRef,
  id,
  index,
  canMove,
  onMove,
}: CardDragOptions) => {
  const [isDragged, setIsDragged] = useState(false);
  const [edge, setEdge] = useState<'top' | 'bottom'>();
  const move = useEffectEvent(onMove);

  useEffect(() => {
    const card = cardRef.current;
    const handle = handleRef.current;
    if (!card || !handle || !canMove) return undefined;
    const own: UploadItemDragData = { type: UPLOAD_ITEM_DRAG_TYPE, itemId: id, index };

    /** Where a card dropped here would stand; undefined when that is where it is. */
    const landing = (
      source: Record<string | symbol, unknown>,
      target: Record<string | symbol, unknown>
    ) => {
      if (!isUploadItemDragData(source)) return undefined;
      const side = extractClosestEdge(target);
      const to = reorderIndex(source.index, index, side);
      if (to === source.index || (side !== 'top' && side !== 'bottom')) return undefined;
      return { id: source.itemId, to, side };
    };

    return combine(
      draggable({
        element: card,
        dragHandle: handle,
        getInitialData: () => ({ ...own }),
        onDragStart: () => setIsDragged(true),
        onDrop: () => setIsDragged(false),
      }),
      dropTargetForElements({
        element: card,
        canDrop: ({ source }) => isUploadItemDragData(source.data),
        getData: ({ input, element }) =>
          attachClosestEdge({ ...own }, { input, element, allowedEdges: ['top', 'bottom'] }),
        onDrag: ({ source, self }) => setEdge(landing(source.data, self.data)?.side),
        onDragLeave: () => setEdge(undefined),
        onDrop: ({ source, self }) => {
          setEdge(undefined);
          const there = landing(source.data, self.data);
          if (there) move(there.id, there.to);
        },
      })
    );
  }, [cardRef, handleRef, id, index, canMove]);

  return { isDragged, edge };
};
