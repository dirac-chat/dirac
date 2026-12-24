import { useCallback, useLayoutEffect, useRef } from 'react';
import { getTouchGesture, isTouchActivation, TouchGesture } from '../utils/timelineTouch';

const LONG_PRESS_DURATION = 500;
// A picture opens when pressed, and held it still is a part of its message.
const INTERACTIVE_SELECTORS =
  'a, button, [role="button"]:not(img), input, textarea, select, [contenteditable]';

export const isInteractivePressTarget = (target: EventTarget): boolean =>
  target instanceof Element && !!target.closest(INTERACTIVE_SELECTORS);

type LongPressPoint = { x: number; y: number };
type LongPressOptions = {
  ignoreInteractive?: boolean;
  /** What can be held, where that is not everything in it. */
  holds?: (target: Element) => boolean;
  /** Cancel a pending press when a recycled row changes message or enters edit mode. */
  identity?: unknown;
  disabled?: boolean;
};

export const useLongPress = (
  onLongPress: (point: LongPressPoint) => void,
  { ignoreInteractive = true, holds, identity, disabled = false }: LongPressOptions = {}
) => {
  const callbackRef = useRef(onLongPress);
  const sessionRef = useRef<TouchGesture>(undefined);
  const cleanupRef = useRef<() => void>(undefined);
  const clear = useCallback(() => {
    cleanupRef.current?.();
    cleanupRef.current = undefined;
  }, []);
  useLayoutEffect(() => {
    callbackRef.current = onLongPress;
  }, [onLongPress]);
  useLayoutEffect(
    () => () => {
      if (sessionRef.current) sessionRef.current.cancelled = true;
      clear();
    },
    [clear, identity, disabled]
  );

  const onTouchStart: React.TouchEventHandler = useCallback(
    (event) => {
      // React events from portals bubble through their logical parent too.
      if (!event.currentTarget.contains(event.target as Node)) return;
      clear();
      if (sessionRef.current?.active) sessionRef.current.cancelled = true;
      sessionRef.current = undefined;
      const target = event.target as Element;
      const host = event.currentTarget;
      const touch = event.touches[0];
      if (
        disabled ||
        !touch ||
        event.touches.length !== 1 ||
        (ignoreInteractive && isInteractivePressTarget(target)) ||
        (holds && !holds(target))
      ) {
        return;
      }
      const shared = getTouchGesture(event.nativeEvent);
      const session: TouchGesture = shared ?? {
        id: touch.identifier,
        active: true,
        cancelled: false,
        held: false,
        target,
        x: touch.clientX,
        y: touch.clientY,
        endedAt: Infinity,
        eligible: () => session.active && !session.cancelled && !session.held,
      };
      sessionRef.current = session;
      if (!session.eligible()) return;
      const doc = host.ownerDocument;
      const rect = target.getBoundingClientRect();
      let timer: number;
      const cancel = () => {
        session.cancelled = true;
        window.clearTimeout(timer);
      };
      const move = (evt: TouchEvent) => {
        const finger = Array.from(evt.touches).find((item) => item.identifier === session.id);
        if (
          evt.touches.length !== 1 ||
          !finger ||
          Math.hypot(finger.clientX - session.x, finger.clientY - session.y) > 10
        ) {
          cancel();
        }
      };
      const end = (evt: TouchEvent) => {
        if (session.held && evt.type === 'touchend' && evt.cancelable) evt.preventDefault();
        if (evt.type === 'touchcancel') session.cancelled = true;
        if (evt.touches.length === 0) {
          session.active = false;
          session.endedAt = performance.now();
          clear();
        } else cancel();
      };
      // Also observe outside the row: a second finger can land elsewhere, and
      // browser scrolling can retain a different event target after pagination.
      timer = window.setTimeout(() => {
        if (!session.eligible() || !host.isConnected || !target.isConnected) {
          cancel();
          return;
        }
        const currentRect = target.getBoundingClientRect();
        const hit = doc.elementFromPoint(session.x, session.y);
        if (
          !hit ||
          !host.contains(hit) ||
          Math.abs(currentRect.top - rect.top) > 2 ||
          Math.abs(currentRect.left - rect.left) > 2
        ) {
          cancel();
          return;
        }
        session.held = true;
        window.getSelection()?.removeAllRanges();
        callbackRef.current({ x: session.x, y: session.y });
      }, LONG_PRESS_DURATION);
      const passive = { capture: true, passive: true } as const;
      doc.addEventListener('touchstart', cancel, passive);
      doc.addEventListener('touchmove', move, passive);
      doc.addEventListener('touchend', end, { capture: true, passive: false });
      doc.addEventListener('touchcancel', end, passive);
      // Scrolls outside the row (including ancestors) must cancel a pending hold.
      doc.addEventListener('scroll', cancel, passive);
      doc.defaultView?.addEventListener('blur', cancel);
      cleanupRef.current = () => {
        window.clearTimeout(timer);
        doc.removeEventListener('touchstart', cancel, true);
        doc.removeEventListener('touchmove', move, true);
        doc.removeEventListener('touchend', end, true);
        doc.removeEventListener('touchcancel', end, true);
        doc.removeEventListener('scroll', cancel, true);
        doc.defaultView?.removeEventListener('blur', cancel);
      };
    },
    [clear, disabled, holds, ignoreInteractive]
  );

  const onContextMenuCapture: React.MouseEventHandler = useCallback(
    (event) => {
      if (!event.currentTarget.contains(event.target as Node)) return;
      const session = sessionRef.current;
      if (!session || !isTouchActivation(event.nativeEvent, session)) return;
      if (ignoreInteractive && isInteractivePressTarget(event.target)) return;
      // Only our recognizer opens touch menus, even if the browser emits its
      // contextmenu before the deadline or after touchend/touchcancel.
      event.preventDefault();
      event.stopPropagation();
    },
    [ignoreInteractive]
  );
  const onClickCapture: React.MouseEventHandler = useCallback((event) => {
    if (!event.currentTarget.contains(event.target as Node)) return;
    const session = sessionRef.current;
    if (
      session &&
      (session.cancelled || session.held) &&
      isTouchActivation(event.nativeEvent, session)
    ) {
      event.preventDefault();
      event.stopPropagation();
    }
  }, []);
  const onPointerDownCapture: React.PointerEventHandler = useCallback(
    (event) => {
      if (event.pointerType === 'touch') return;
      clear();
      sessionRef.current = undefined;
    },
    [clear]
  );
  const onKeyDownCapture: React.KeyboardEventHandler = useCallback(() => {
    clear();
    sessionRef.current = undefined;
  }, [clear]);

  return {
    onTouchStart,
    onContextMenuCapture,
    onClickCapture,
    onPointerDownCapture,
    onKeyDownCapture,
  };
};
