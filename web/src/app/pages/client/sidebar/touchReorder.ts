/**
 * Reordering the rail by touch and pen, where the mouse drags: a browser
 * fires no drag events from a finger.
 *
 * A long press picks the item up (felt, with the platform's own long press
 * haptic, and seen: a copy of it lifts under the finger and the item dims as
 * a dragged one does); moving it then drags, beside the finger, with the rail scrolling by itself near
 * its ends, and the drop line shows where it goes, as it does for the mouse;
 * lifting the finger drops it there. A tap stays a tap, and a finger that
 * moves before the press is long is a scroll. A second finger, Escape, or the
 * browser taking the gesture puts it back. A long press released without a
 * move opens the item's menu, as a long press did before.
 *
 * Items carry `data-touch-reorder="<scope>"` (picked up and dropped on) or
 * `data-touch-target="<scope>"` (dropped on only), and `data-touch-key`.
 * An item whose menu belongs to an element inside it marks that element with
 * `data-touch-menu`.
 * The caller says what may be dropped where (`kinds`) and does the move
 * (`onDrop`), with what the mouse's drop does. Alt+ArrowUp and Alt+ArrowDown
 * move a focused item by keyboard (`onKeyboardMove`).
 */
import { RefObject, useEffect, useRef, useSyncExternalStore } from 'react';
import { config } from 'folds';
import { setCustomNativeDragPreview } from '@atlaskit/pragmatic-drag-and-drop/element/set-custom-native-drag-preview';

import { TouchDropKind, dropKindAt } from './touchDropKind';

export type { TouchDropKind } from './touchDropKind';
export { dropKindAt } from './touchDropKind';

/** How long a press must be held to pick an item up. */
export const LONG_PRESS_MS = 400;
/** How far a finger may move before the long press: farther is a scroll. */
export const MOVE_SLOP_PX = 8;
/** How near an end of the rail a dragged item scrolls it. */
const EDGE_PX = 56;
/** The fastest the rail scrolls by itself, per frame. */
const MOST_SCROLL_PX = 14;
/** A picked-up item, where it was. */
const LIFTED_TRANSFORM = 'scale(1.08)';
/** A carried item, beside the finger. */
const DRAGGED_TRANSFORM = 'translateX(60%) scale(1.08)';

type DragState = {
  scope?: string;
  source?: string;
  target?: string;
  kind?: TouchDropKind;
};

let shown: DragState = {};
const listeners = new Set<() => void>();
const show = (next: DragState) => {
  shown = next;
  listeners.forEach((listener) => listener());
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/**
 * What a touch drag shows on the item `key` of `scope`: whether it is the
 * one picked up, and where a drop on it would put the dragged item.
 */
export const useTouchDrag = (
  scope: string,
  key: string
): { lifted: boolean; drop: TouchDropKind | undefined } => {
  const lifted = useSyncExternalStore(
    subscribe,
    () => shown.scope === scope && shown.source === key
  );
  const drop = useSyncExternalStore(subscribe, () =>
    shown.scope === scope && shown.target === key ? shown.kind : undefined
  );
  return { lifted, drop };
};

/** The props that make an element an item of `scope` the finger can pick up. */
export const touchItem = (scope: string, key: string) => ({
  'data-touch-reorder': scope,
  'data-touch-key': key,
  'aria-keyshortcuts': 'Alt+ArrowUp Alt+ArrowDown',
});

/** The props that make an element a place of `scope` to drop on only. */
export const touchTarget = (scope: string, key: string) => ({
  'data-touch-target': scope,
  'data-touch-key': key,
});

export type TouchReorderOptions = {
  scope: string;
  /** The rail's scrolling element: items are looked for inside it. */
  scrollRef: RefObject<HTMLElement | null>;
  /** What dropping `source` on `target` may do; none: no drop there. */
  kinds: (target: string, source: string) => TouchDropKind[];
  /**
   * Where a drop on `target` really lands, when a big place stands for a
   * small one (a whole group for the thin gap beside it): what is shown and
   * dropped on is the answer.
   */
  place?: (target: string, kind: TouchDropKind) => { target: string; kind: TouchDropKind };
  onDrop: (source: string, target: string, kind: TouchDropKind) => void;
  /** Moves `source` one place up or down, by keyboard. */
  onKeyboardMove?: (source: string, direction: 'up' | 'down') => void;
};

const cssEscape = (value: string) =>
  typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(value) : value.replace(/"/g, '\\"');

/**
 * The carried copy of a rail item, one look for the finger and the mouse:
 * slightly larger, with a soft shadow, at full strength. The item itself
 * stays in its place as a faint placeholder (`data-drag-source`).
 */
export const liftedCopy = (source: HTMLElement): HTMLElement => {
  const box = source.getBoundingClientRect();
  const copy = source.cloneNode(true) as HTMLElement;
  [
    'data-touch-reorder',
    'data-touch-key',
    'data-touch-target',
    'data-drag-source',
    'aria-disabled',
    'id',
  ].forEach((name) => copy.removeAttribute(name));
  copy.setAttribute('aria-hidden', 'true');
  Object.assign(copy.style, {
    width: `${box.width}px`,
    height: `${box.height}px`,
    margin: '0',
    opacity: '1',
    pointerEvents: 'none',
    transform: LIFTED_TRANSFORM,
    transformOrigin: 'center',
    boxShadow: config.shadow.E400,
    borderRadius: config.radii.R400,
  });
  return copy;
};

/** Room around the mouse's copy for its shadow, which a drag image clips. */
const PREVIEW_ROOM_PX = 12;

/**
 * The mouse's drag image: the same carried copy as the finger's, held where
 * the pointer took the item.
 */
export const liftedDragPreview = ({
  nativeSetDragImage,
  source,
  location,
}: {
  nativeSetDragImage: ((image: Element, x: number, y: number) => void) | null;
  source: { element: HTMLElement };
  location: { current: { input: { clientX: number; clientY: number } } };
}): void => {
  const box = source.element.getBoundingClientRect();
  const { clientX, clientY } = location.current.input;
  setCustomNativeDragPreview({
    nativeSetDragImage,
    getOffset: () => ({
      x: clientX - box.left + PREVIEW_ROOM_PX,
      y: clientY - box.top + PREVIEW_ROOM_PX,
    }),
    render: ({ container }) => {
      // eslint-disable-next-line no-param-reassign
      container.style.padding = `${PREVIEW_ROOM_PX}px`;
      container.append(liftedCopy(source.element));
    },
  });
};

/** The touch and pen reordering of one kind of item on the rail. */
export const useTouchReorder = (options: TouchReorderOptions): void => {
  const { scope, scrollRef } = options;
  // Read when used: a new arrangement does not drop what the finger holds.
  const latest = useRef(options);
  latest.current = options;
  useEffect(() => {
    const kinds: TouchReorderOptions['kinds'] = (target, source) =>
      latest.current.kinds(target, source);
    const onDrop: TouchReorderOptions['onDrop'] = (source, target, kind) =>
      latest.current.onDrop(source, target, kind);
    const root = scrollRef.current;
    if (!root) return undefined;
    const itemSelector = `[data-touch-reorder="${cssEscape(scope)}"]`;
    const placeSelector = `${itemSelector},[data-touch-target="${cssEscape(scope)}"]`;

    type Session = {
      pointer: number;
      source: HTMLElement;
      key: string;
      startX: number;
      startY: number;
      x: number;
      y: number;
      timer?: ReturnType<typeof setTimeout>;
      lifted: boolean;
      dragging: boolean;
      clone?: HTMLElement;
      offsetX: number;
      offsetY: number;
      frame?: number;
      target?: string;
      kind?: TouchDropKind;
    };
    let session: Session | undefined;
    // A click that follows a lift is the lift's, not a tap.
    let swallowClickUntil = 0;
    // The touch that ends a lift makes no mouse events either: a mousedown
    // made from it would close the menu the lift has just opened.
    let liftTouchEnding = false;
    // The menu a long press opens is sent by this code once the press ends.
    let ownMenu = false;

    const place = (session_: Session) => {
      const { clone } = session_;
      if (!clone) return;
      clone.style.left = `${session_.x - session_.offsetX}px`;
      clone.style.top = `${session_.y - session_.offsetY}px`;
    };

    const end = (dropIt: boolean) => {
      const current = session;
      session = undefined;
      if (!current) return;
      clearTimeout(current.timer);
      if (current.frame !== undefined) cancelAnimationFrame(current.frame);
      current.clone?.remove();
      if (current.lifted) {
        swallowClickUntil = Date.now() + 600;
        liftTouchEnding = true;
        show({});
      }
      if (dropIt && current.dragging && current.target && current.kind) {
        onDrop(current.key, current.target, current.kind);
      } else if (dropIt && current.lifted && !current.dragging) {
        // Held and let go where it was: the item's menu, as a long press
        // opened it before.
        const menuOwner =
          current.source.querySelector<HTMLElement>('[data-touch-menu]') ?? current.source;
        const box = menuOwner.getBoundingClientRect();
        ownMenu = true;
        menuOwner.dispatchEvent(
          new MouseEvent('contextmenu', {
            bubbles: true,
            cancelable: true,
            clientX: box.left + box.width / 2,
            clientY: box.top + box.height / 2,
          })
        );
        ownMenu = false;
      }
    };

    /** The place under the finger, or the nearest one along the rail. */
    const placeAt = (x: number, y: number): HTMLElement | undefined => {
      const under = document.elementFromPoint(x, y)?.closest<HTMLElement>(placeSelector);
      if (under && root.contains(under)) return under;
      let nearest: HTMLElement | undefined;
      let distance = Infinity;
      const bounds = root.getBoundingClientRect();
      if (y < bounds.top || y > bounds.bottom) return undefined;
      root.querySelectorAll<HTMLElement>(placeSelector).forEach((element) => {
        const box = element.getBoundingClientRect();
        if (box.height === 0) return;
        const away = y < box.top ? box.top - y : Math.max(0, y - box.bottom);
        if (away < distance) {
          distance = away;
          nearest = element;
        }
      });
      return distance <= 24 ? nearest : undefined;
    };

    const aim = (current: Session) => {
      const element = placeAt(current.x, current.y);
      const key = element?.dataset.touchKey;
      let kind: TouchDropKind | undefined;
      if (element && key && key !== current.key) {
        kind = dropKindAt(kinds(key, current.key), element.getBoundingClientRect(), current.y);
      }
      let target = kind ? key : undefined;
      const { place: placed } = latest.current;
      if (target && kind && placed) ({ target, kind } = placed(target, kind));
      if (target === current.target && kind === current.kind) return;
      // eslint-disable-next-line no-param-reassign
      current.target = target;
      // eslint-disable-next-line no-param-reassign
      current.kind = kind;
      show({ scope, source: current.key, target, kind });
    };

    const scrollNearEnds = () => {
      const current = session;
      if (!current?.dragging) return;
      const box = root.getBoundingClientRect();
      let step = 0;
      if (current.y < box.top + EDGE_PX) {
        step = -MOST_SCROLL_PX * Math.min(1, (box.top + EDGE_PX - current.y) / EDGE_PX);
      } else if (current.y > box.bottom - EDGE_PX) {
        step = MOST_SCROLL_PX * Math.min(1, (current.y - (box.bottom - EDGE_PX)) / EDGE_PX);
      }
      if (step !== 0) {
        const before = root.scrollTop;
        root.scrollTop += step;
        if (root.scrollTop !== before) aim(current);
      }
      current.frame = requestAnimationFrame(scrollNearEnds);
    };

    const lift = () => {
      const current = session;
      if (!current) return;
      current.lifted = true;
      // Felt through the platform: Android's webview gives its long press
      // haptic itself, and a second buzz of ours made it a double one.
      const box = current.source.getBoundingClientRect();
      current.offsetX = current.x - box.left;
      current.offsetY = current.y - box.top;
      const clone = liftedCopy(current.source);
      clone.dataset.touchLifted = 'true';
      Object.assign(clone.style, {
        position: 'fixed',
        left: `${box.left}px`,
        top: `${box.top}px`,
        zIndex: '10000',
        transition: 'transform 120ms ease-out',
      });
      document.body.append(clone);
      current.clone = clone;
      show({ scope, source: current.key });
    };

    const onPointerDown = (event: PointerEvent) => {
      if (event.pointerType === 'mouse') return;
      if (session) {
        // A second finger: whatever was picked up goes back.
        end(false);
        return;
      }
      if (!event.isPrimary || event.button > 0) return;
      const source = (event.target as Element | null)?.closest<HTMLElement>(itemSelector);
      const key = source?.dataset.touchKey;
      if (!source || !key || !root.contains(source)) return;
      session = {
        pointer: event.pointerId,
        source,
        key,
        startX: event.clientX,
        startY: event.clientY,
        x: event.clientX,
        y: event.clientY,
        lifted: false,
        dragging: false,
        offsetX: 0,
        offsetY: 0,
      };
      session.timer = setTimeout(lift, LONG_PRESS_MS);
    };

    const onPointerMove = (event: PointerEvent) => {
      const current = session;
      if (!current || event.pointerId !== current.pointer) return;
      current.x = event.clientX;
      current.y = event.clientY;
      const moved = Math.hypot(current.x - current.startX, current.y - current.startY);
      if (!current.lifted) {
        // Moved before the press was long: a scroll, not a pick-up.
        if (moved > MOVE_SLOP_PX) end(false);
        return;
      }
      if (!current.dragging && moved > MOVE_SLOP_PX) {
        current.dragging = true;
        current.frame = requestAnimationFrame(scrollNearEnds);
        // Carried, the item rides beside the finger, so that neither covers
        // the line that shows where it lands.
        if (current.clone) current.clone.style.transform = DRAGGED_TRANSFORM;
      }
      place(current);
      if (current.dragging) aim(current);
    };

    const onPointerUp = (event: PointerEvent) => {
      if (!session || event.pointerId !== session.pointer) return;
      end(true);
    };
    const onPointerCancel = (event: PointerEvent) => {
      if (!session || event.pointerId !== session.pointer) return;
      end(false);
    };
    // While an item is held, the finger moves it, not the rail.
    const onTouchMove = (event: TouchEvent) => {
      if (session?.lifted && event.cancelable) event.preventDefault();
    };
    // A new touch is a new gesture: only the click of the lift's own touch
    // is swallowed, never a quick tap that follows it.
    const onAnyPointerDown = (event: PointerEvent) => {
      if (session || !event.isPrimary) return;
      swallowClickUntil = 0;
      liftTouchEnding = false;
    };
    const onTouchEnd = (event: TouchEvent) => {
      if (!liftTouchEnding || event.touches.length > 0) return;
      liftTouchEnding = false;
      if (event.cancelable) event.preventDefault();
    };
    const onTouchStart = (event: TouchEvent) => {
      if (session && event.touches.length > 1) end(false);
    };
    // The long press's own menu waits for the end of the press.
    const onContextMenu = (event: Event) => {
      if (ownMenu || !session) return;
      event.preventDefault();
      event.stopPropagation();
    };
    // A browser that drags elements from a long press itself (Chrome on
    // Android) does not take over the item the finger holds.
    const onDragStart = (event: DragEvent) => {
      if (session) event.preventDefault();
    };
    const onClick = (event: MouseEvent) => {
      if (Date.now() < swallowClickUntil) {
        swallowClickUntil = 0;
        event.preventDefault();
        event.stopPropagation();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && session) {
        event.preventDefault();
        event.stopPropagation();
        end(false);
        return;
      }
      const { onKeyboardMove } = latest.current;
      if (!onKeyboardMove || !event.altKey) return;
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
      const item = (event.target as Element | null)?.closest<HTMLElement>(itemSelector);
      const key = item?.dataset.touchKey;
      if (!item || !key || !root.contains(item)) return;
      event.preventDefault();
      event.stopPropagation();
      onKeyboardMove(key, event.key === 'ArrowUp' ? 'up' : 'down');
      // The item keeps the focus where it went.
      requestAnimationFrame(() =>
        root
          .querySelector<HTMLElement>(`${itemSelector}[data-touch-key="${cssEscape(key)}"]`)
          ?.focus()
      );
    };

    window.addEventListener('pointerdown', onAnyPointerDown, true);
    root.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerCancel);
    window.addEventListener('touchmove', onTouchMove, { passive: false });
    window.addEventListener('touchstart', onTouchStart);
    window.addEventListener('touchend', onTouchEnd, { passive: false });
    window.addEventListener('contextmenu', onContextMenu, true);
    window.addEventListener('click', onClick, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('dragstart', onDragStart, true);
    return () => {
      end(false);
      window.removeEventListener('pointerdown', onAnyPointerDown, true);
      root.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerCancel);
      window.removeEventListener('touchmove', onTouchMove);
      window.removeEventListener('touchstart', onTouchStart);
      window.removeEventListener('touchend', onTouchEnd);
      window.removeEventListener('contextmenu', onContextMenu, true);
      window.removeEventListener('click', onClick, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('dragstart', onDragStart, true);
    };
  }, [scope, scrollRef]);
};
