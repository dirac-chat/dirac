import { RefObject, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  draggable,
  dropTargetForElements,
} from '@atlaskit/pragmatic-drag-and-drop/adapter/element-adapter';
import { autoScrollForElements } from '@atlaskit/pragmatic-drag-and-drop-auto-scroll/element';
import { combine } from '@atlaskit/pragmatic-drag-and-drop/utils/combine';
import { Side, edgeOf } from './arrangeItems';
import { useRailGroup } from './RailSlot';
import {
  TouchDropKind,
  TouchReorderOptions,
  dropKindAt,
  liftedDragPreview,
  touchItem,
  touchTarget,
  useTouchDrag,
  useTouchReorder,
} from './touchReorder';

const SCOPE = 'spaces';
const PLACES = `[data-touch-reorder="${SCOPE}"], [data-touch-target="${SCOPE}"]`;

type Drop = { target: string; kind: TouchDropKind };
type Point = { clientX: number; clientY: number };

/** Where the mouse, of which there is one, would drop what it holds. */
let aimed: Drop | undefined;
const watching = new Set<() => void>();
const aimAt = (next: Drop | undefined) => {
  if (aimed?.target === next?.target && aimed?.kind === next?.kind) return;
  aimed = next;
  watching.forEach((look) => look());
};
const watchAim = (look: () => void) => {
  watching.add(look);
  return () => {
    watching.delete(look);
  };
};

const isSpace = ({ source }: { source: { data: Record<string, unknown> } }): boolean =>
  source.data.type === SCOPE;

type SpaceDragOptions = Pick<TouchReorderOptions, 'kinds' | 'onDrop' | 'onKeyboardMove'> & {
  scrollRef: RefObject<HTMLElement | null>;
};

/**
 * Moving the tiles in `stackRef`: by the mouse, and by touch, pen and keyboard
 * with the same rules.
 */
export const useSpaceDrag = (
  stackRef: RefObject<HTMLElement | null>,
  options: SpaceDragOptions
): void => {
  const { scrollRef } = options;
  const latest = useRef(options);
  latest.current = options;
  useTouchReorder({ scope: SCOPE, ...options });

  useEffect(() => {
    const stack = stackRef.current;
    const scroller = scrollRef.current;
    if (!stack || !scroller) return undefined;
    /** Only what lies under the pointer is meant, not what is nearest to it. */
    const aim = (source: string, { clientX, clientY }: Point): Drop | undefined => {
      // The library keeps an element of its own under the pointer where that came in.
      const under = document
        .elementsFromPoint(clientX, clientY)
        .find((element) => !element.hasAttribute('data-pdnd-honey-pot'));
      const place = under?.closest<HTMLElement>(PLACES);
      const target = place?.dataset.touchKey;
      if (!target || !stack.contains(place)) return undefined;
      const allowed = latest.current.kinds(target, source);
      const kind = dropKindAt(allowed, place.getBoundingClientRect(), clientY);
      return kind && { target, kind };
    };
    const forget = () => aimAt(undefined);
    return combine(
      forget,
      dropTargetForElements({
        element: stack,
        canDrop: isSpace,
        // Asked at every step within the stack, as it is one target for all its tiles.
        getData: ({ source, input }) => {
          aimAt(aim(String(source.data.id), input));
          return {};
        },
        onDragLeave: forget,
        // Where the line shows, also when the last bit of the way was not told of.
        onDrop: ({ source }) => {
          const at = aimed;
          forget();
          const id = String(source.data.id);
          if (at && latest.current.kinds(at.target, id).includes(at.kind))
            latest.current.onDrop(id, at.target, at.kind);
        },
      }),
      autoScrollForElements({ element: scroller, canScroll: isSpace })
    );
  }, [stackRef, scrollRef]);
};

const useDropAt = (id: string): TouchDropKind | undefined => {
  const byMouse = useSyncExternalStore(
    watchAim,
    useCallback(() => (aimed?.target === id ? aimed.kind : undefined), [id])
  );
  const touch = useTouchDrag(SCOPE, id);
  return byMouse ?? touch.drop;
};

const marksOf = (kind: TouchDropKind | undefined) => ({
  'data-drop-above': kind === 'reorder-above' || undefined,
  'data-drop-below': kind === 'reorder-below' || undefined,
  'data-drop-child': kind === 'make-child' || undefined,
});

/** What shows on the frame of an open folder while something would be dropped above or below it. */
export const useFrameMarks = (folderId: string) => {
  const above = useDropAt(edgeOf(folderId, 'above'));
  const below = useDropAt(edgeOf(folderId, 'below'));
  return marksOf(above ?? below);
};

/** The props of an edge of an open folder, which is dropped on only. */
export const edgeProps = (folderId: string, side: Side) => ({
  'data-side': side,
  ...touchTarget(SCOPE, edgeOf(folderId, side)),
});

/**
 * The props of a tile that can be moved, unless it stands in for one that is
 * in its folder. In a collapsed account none can.
 */
export const useMovableTile = (id: string, standIn = false) => {
  const [element, setElement] = useState<HTMLButtonElement | null>(null);
  const collapsed = useRailGroup().collapsed || standIn;
  const [dragged, setDragged] = useState(false);
  const { lifted } = useTouchDrag(SCOPE, id);
  const marks = marksOf(useDropAt(id));
  useEffect(() => {
    if (!element || collapsed) return undefined;
    const stop = draggable({
      element,
      getInitialData: () => ({ type: SCOPE, id }),
      onGenerateDragPreview: liftedDragPreview,
      onDragStart: () => setDragged(true),
      onDrop: () => setDragged(false),
    });
    return () => {
      stop();
      setDragged(false);
    };
  }, [element, id, collapsed]);
  const held = dragged || lifted;
  return {
    ref: setElement,
    'data-drag-source': held,
    'aria-disabled': held || undefined,
    ...marks,
    ...(collapsed ? undefined : touchItem(SCOPE, id)),
  };
};
