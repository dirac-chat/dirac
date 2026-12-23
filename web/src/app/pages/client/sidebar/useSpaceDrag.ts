import { RefObject, createContext, useContext, useEffect, useRef, useState } from 'react';
import {
  draggable,
  dropTargetForElements,
} from '@atlaskit/pragmatic-drag-and-drop/adapter/element-adapter';
import { autoScrollForElements } from '@atlaskit/pragmatic-drag-and-drop-auto-scroll/element';
import { combine } from '@atlaskit/pragmatic-drag-and-drop/utils/combine';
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
/** How far beside a tile it is still the one meant: the room between two. */
const NEAR_PX = 12;

type Drop = { target: string; kind: TouchDropKind };

/** Where the mouse would drop what it holds. */
const MouseDropContext = createContext<Drop | undefined>(undefined);
export const MouseDropProvider = MouseDropContext.Provider;

const isSpace = ({ source }: { source: { data: Record<string, unknown> } }): boolean =>
  source.data.type === SCOPE;

/** The tile at this height, or the nearest one. */
const tileAt = (stack: HTMLElement, y: number): HTMLElement | undefined => {
  let nearest: HTMLElement | undefined;
  let least = NEAR_PX;
  const tiles = `[data-touch-reorder="${SCOPE}"], [data-touch-target="${SCOPE}"]`;
  stack.querySelectorAll<HTMLElement>(tiles).forEach((tile) => {
    const { top, bottom } = tile.getBoundingClientRect();
    const away = Math.max(top - y, y - bottom, 0);
    if (away < least) {
      least = away;
      nearest = tile;
    }
  });
  return nearest;
};

type SpaceDragOptions = Pick<TouchReorderOptions, 'kinds' | 'onDrop' | 'onKeyboardMove'> & {
  scrollRef: RefObject<HTMLElement | null>;
  /** What is really dropped on, and where the line for it is. */
  place: NonNullable<TouchReorderOptions['place']>;
};

/**
 * Moving the tiles in `stackRef`: by the mouse, and by touch, pen and keyboard
 * with the same rules. Answers where the mouse would drop now.
 */
export const useSpaceDrag = (
  stackRef: RefObject<HTMLElement | null>,
  options: SpaceDragOptions
) => {
  const { scrollRef } = options;
  const latest = useRef(options);
  latest.current = options;
  const [drop, setDrop] = useState<Drop>();
  useTouchReorder({ scope: SCOPE, ...options });

  useEffect(() => {
    const stack = stackRef.current;
    const scroller = scrollRef.current;
    if (!stack || !scroller) return undefined;
    const aim = (source: string, y: number): Drop | undefined => {
      const tile = tileAt(stack, y);
      const target = tile?.dataset.touchKey;
      if (!tile || !target) return undefined;
      const { kinds, place } = latest.current;
      const kind = dropKindAt(kinds(target, source), tile.getBoundingClientRect(), y);
      return kind && place(target, kind);
    };
    const show = (next: Drop | undefined) =>
      setDrop((now) => (now?.target === next?.target && now?.kind === next?.kind ? now : next));
    return combine(
      dropTargetForElements({
        element: stack,
        canDrop: isSpace,
        onDrag: ({ source, location }) =>
          show(aim(String(source.data.id), location.current.input.clientY)),
        onDragLeave: () => show(undefined),
        onDrop: ({ source, location }) => {
          show(undefined);
          const id = String(source.data.id);
          const at = aim(id, location.current.input.clientY);
          if (at) latest.current.onDrop(id, at.target, at.kind);
        },
      }),
      autoScrollForElements({ element: scroller, canScroll: isSpace })
    );
  }, [stackRef, scrollRef]);
  return drop;
};

/** What shows on a tile, or on the frame of an open folder, that something can be dropped at. */
export const useDropMark = (id: string) => {
  const mouse = useContext(MouseDropContext);
  const touch = useTouchDrag(SCOPE, id);
  const kind = mouse?.target === id ? mouse.kind : touch.drop;
  return {
    'data-drop-above': kind === 'reorder-above' || undefined,
    'data-drop-below': kind === 'reorder-below' || undefined,
    'data-drop-child': kind === 'make-child' || undefined,
  };
};

/** The props of a tile that is dropped on only: the button of an open folder. */
export const dropTile = (id: string) => touchTarget(SCOPE, id);

/**
 * The props of a tile that can be moved, unless it stands in for one that is
 * in its folder. In a collapsed account none can.
 */
export const useMovableTile = (id: string, standIn = false) => {
  const [element, setElement] = useState<HTMLButtonElement | null>(null);
  const collapsed = useRailGroup().collapsed || standIn;
  const [dragged, setDragged] = useState(false);
  const { lifted } = useTouchDrag(SCOPE, id);
  const marks = useDropMark(id);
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
  return {
    ref: setElement,
    'data-drag-source': dragged || lifted,
    ...marks,
    ...(collapsed ? undefined : touchItem(SCOPE, id)),
  };
};
