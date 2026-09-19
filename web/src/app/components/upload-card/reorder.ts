import type { Edge } from '@atlaskit/pragmatic-drag-and-drop-hitbox/types';

// Drag payload for reordering staged attachments in the upload board. The
// `type` tag is what keeps the board's drag monitor from reacting to other
// pragmatic-dnd drags in the app (sidebar spaces, poll options, …).
export const UPLOAD_ITEM_DRAG_TYPE = 'upload-item';

export type UploadItemDragData = {
  type: typeof UPLOAD_ITEM_DRAG_TYPE;
  itemId: string;
  index: number;
};

export const isUploadItemDragData = (
  data: Record<string | symbol, unknown>
): data is UploadItemDragData =>
  data.type === UPLOAD_ITEM_DRAG_TYPE &&
  typeof data.itemId === 'string' &&
  typeof data.index === 'number';

/**
 * Where a dragged item lands once it is lifted out of `from` and dropped on
 * the `edge` of the item at `to`. Returns the index in the *resulting* list —
 * the index the item is inserted at after its removal — which is what the list
 * atom's `MOVE` action takes. A drop on the item's own edges is a no-op index.
 */
export const reorderIndex = (from: number, to: number, edge: Edge | null): number => {
  const desired = edge === 'bottom' ? to + 1 : to;
  return from < desired ? desired - 1 : desired;
};
