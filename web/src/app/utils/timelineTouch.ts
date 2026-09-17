const MOVE_THRESHOLD = 10;
const SCROLL_LINGER_MS = 150;
const ACTIVATION_TAIL_MS = 1000;

export type TouchGesture = {
  id: number;
  active: boolean;
  cancelled: boolean;
  held: boolean;
  target: Element;
  x: number;
  y: number;
  endedAt: number;
  eligible: () => boolean;
};

// Native capture runs before React's bubbling touch handlers. Sharing the
// session itself preserves cancellation across pauses and rerenders.
const gestures = new WeakMap<Event, TouchGesture>();
export const getTouchGesture = (event: Event) => gestures.get(event);

export const isTouchActivation = (event: MouseEvent, gesture: TouchGesture): boolean => {
  const capabilities = (
    event as MouseEvent & { sourceCapabilities?: { firesTouchEvents: boolean } }
  ).sourceCapabilities;
  if (capabilities) return capabilities.firesTouchEvents;
  const { pointerType } = event as PointerEvent;
  if (pointerType) return pointerType === 'touch';
  // Keyboard/AT clicks remain usable after cancellation. Older WebViews expose
  // contextmenu as a MouseEvent, so use the bounded touch session there.
  if ((event.type === 'click' || event.type === 'dblclick') && event.detail === 0) return false;
  return (
    (gesture.active || performance.now() - gesture.endedAt < ACTIVATION_TAIL_MS) &&
    event.target instanceof Node &&
    (gesture.target.contains(event.target) ||
      (event.target instanceof Element && event.target.contains(gesture.target)))
  );
};

/** Native scrolling stays passive; only the resulting activation is cancelled. */
export function observeTimelineTouches(el: HTMLElement): () => void {
  const doc = el.ownerDocument;
  let gesture: TouchGesture | undefined;
  let lastScroll = -Infinity;
  let originTop = 0;
  let originLeft = 0;
  let originRect: DOMRect | undefined;
  let observedTop = el.scrollTop;
  let observedLeft = el.scrollLeft;

  const cancel = () => {
    if (gesture) gesture.cancelled = true;
  };
  const changedTarget = (session: TouchGesture) => {
    if (!session.target.isConnected || !el.contains(session.target)) return true;
    const rect = session.target.getBoundingClientRect();
    return (
      !!originRect &&
      (Math.abs(rect.top - originRect.top) > 2 || Math.abs(rect.left - originRect.left) > 2)
    );
  };
  const onStart = (event: TouchEvent) => {
    if (gesture?.active) {
      // Includes a second finger landing outside this scroll container.
      cancel();
      gestures.set(event, gesture);
      return;
    }
    if (!(event.target instanceof Element) || !el.contains(event.target)) return;
    const touch = event.touches[0];
    if (!touch) return;
    // A new touch can arrive before the queued scroll event (notably while
    // stopping compositor-driven momentum). Detect the offset change directly.
    if (el.scrollTop !== observedTop || el.scrollLeft !== observedLeft) {
      lastScroll = performance.now();
      observedTop = el.scrollTop;
      observedLeft = el.scrollLeft;
    }
    originTop = el.scrollTop;
    originLeft = el.scrollLeft;
    originRect = event.target.getBoundingClientRect();
    const session: TouchGesture = {
      id: touch.identifier,
      active: true,
      cancelled: event.touches.length !== 1 || performance.now() - lastScroll < SCROLL_LINGER_MS,
      held: false,
      target: event.target,
      x: touch.clientX,
      y: touch.clientY,
      endedAt: Infinity,
      eligible: () => {
        // Scroll delivery can lag behind the timer; also read the offset.
        if (el.scrollTop !== originTop || el.scrollLeft !== originLeft || changedTarget(session)) {
          session.cancelled = true;
        }
        return gesture === session && session.active && !session.cancelled && !session.held;
      },
    };
    gesture = session;
    gestures.set(event, session);
  };
  const onMove = (event: TouchEvent) => {
    if (!gesture?.active) return;
    const touch = Array.from(event.touches).find((item) => item.identifier === gesture?.id);
    if (
      event.touches.length !== 1 ||
      !touch ||
      Math.hypot(touch.clientX - gesture.x, touch.clientY - gesture.y) > MOVE_THRESHOLD
    ) {
      cancel();
    }
  };
  const onEnd = (event: TouchEvent) => {
    if (!gesture?.active) return;
    // A successful hold mounts a portal. Its compatibility click can hit the
    // new drawer/overlay, outside this container, so cancel it at the source.
    if (gesture.held && event.type === 'touchend' && event.cancelable) event.preventDefault();
    if (event.type === 'touchcancel') cancel();
    gesture.eligible();
    // Multi-touch stays disqualified until every finger is lifted.
    if (event.touches.length === 0) {
      gesture.active = false;
      gesture.endedAt = performance.now();
    }
  };
  const onScroll = () => {
    observedTop = el.scrollTop;
    observedLeft = el.scrollLeft;
    lastScroll = performance.now();
    if (gesture?.active) cancel();
  };
  const onActivation = (event: MouseEvent) => {
    if (!gesture || !isTouchActivation(event, gesture)) return;
    if (gesture.cancelled || gesture.held) {
      event.preventDefault();
      event.stopPropagation();
    }
  };
  const onPointerDown = (event: PointerEvent) => {
    if (event.pointerType === 'touch') return;
    cancel();
    gesture = undefined;
  };
  const onKeyDown = () => {
    cancel();
    gesture = undefined;
  };
  const onBlur = () => {
    cancel();
    if (gesture) {
      gesture.active = false;
      gesture.endedAt = performance.now();
    }
  };
  const passive = { capture: true, passive: true } as const;
  doc.addEventListener('touchstart', onStart, passive);
  doc.addEventListener('touchmove', onMove, passive);
  doc.addEventListener('touchend', onEnd, { capture: true, passive: false });
  doc.addEventListener('touchcancel', onEnd, passive);
  doc.addEventListener('pointerdown', onPointerDown, passive);
  doc.addEventListener('keydown', onKeyDown, passive);
  doc.defaultView?.addEventListener('blur', onBlur);
  doc.addEventListener('visibilitychange', onBlur);
  // Capture also observes horizontal scrolling in image groups/code blocks.
  el.addEventListener('scroll', onScroll, passive);
  el.addEventListener('click', onActivation, true);
  el.addEventListener('dblclick', onActivation, true);
  el.addEventListener('contextmenu', onActivation, true);
  return () => {
    onBlur();
    doc.removeEventListener('touchstart', onStart, true);
    doc.removeEventListener('touchmove', onMove, true);
    doc.removeEventListener('touchend', onEnd, true);
    doc.removeEventListener('touchcancel', onEnd, true);
    doc.removeEventListener('pointerdown', onPointerDown, true);
    doc.removeEventListener('keydown', onKeyDown, true);
    doc.defaultView?.removeEventListener('blur', onBlur);
    doc.removeEventListener('visibilitychange', onBlur);
    el.removeEventListener('scroll', onScroll, true);
    el.removeEventListener('click', onActivation, true);
    el.removeEventListener('dblclick', onActivation, true);
    el.removeEventListener('contextmenu', onActivation, true);
  };
}
