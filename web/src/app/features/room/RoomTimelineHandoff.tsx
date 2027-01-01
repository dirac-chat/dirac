import React, {
  createContext,
  DragEventHandler,
  ReactNode,
  SyntheticEvent,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  WheelEventHandler,
} from 'react';
import { Box, config } from 'folds';
import { DefaultPlaceholder, MessageBase } from '../../components/message';
import { dialogOpen, editableActiveElement } from '../../utils/dom';
import * as css from './RoomTimelineHandoff.css';

const HOLD_MS = 150;
/** The keys that scroll up. */
const UP_KEYS = new Set(['ArrowUp', 'PageUp', 'Home']);

// The room page listens for file drops outside the editor too. Intercept
// drags before they can reach that listener while the outgoing room is shown.
const blockDrag: DragEventHandler<HTMLDivElement> = (event) => {
  event.preventDefault();
  event.stopPropagation();
};

/** Same palette and spacing as the timeline while the room's details arrive. */
export function RoomTimelinePlaceholder() {
  return (
    <Box
      aria-hidden
      data-timeline-loading
      grow="Yes"
      direction="Column"
      justifyContent="End"
      style={{ padding: `${config.space.S600} 0` }}
    >
      <MessageBase>
        <DefaultPlaceholder />
      </MessageBase>
      <MessageBase>
        <DefaultPlaceholder />
      </MessageBase>
      <MessageBase>
        <DefaultPlaceholder />
      </MessageBase>
    </Box>
  );
}

const TakeCopyAway = createContext<() => void>(() => undefined);

/** Around what shows in place of a timeline that crashed: no copy lies over that. */
export function RoomTimelineCrashed({ children }: { children: ReactNode }) {
  const takeCopyAway = useContext(TakeCopyAway);
  useLayoutEffect(() => {
    takeCopyAway();
  }, [takeCopyAway]);
  return children;
}

/** The message the copy shows there: of a group of pictures, the picture. */
const messageSeenAt = (copy: Element, x: number, y: number): string | undefined =>
  Array.from(copy.querySelectorAll<HTMLElement>('[data-copied-message]'))
    .reverse()
    .find((row) => {
      const box = row.getBoundingClientRect();
      return x >= box.left && x < box.right && y >= box.top && y < box.bottom;
    })?.dataset.copiedMessage;

type HandoffProps = {
  /**
   * Whether the successor takes over by itself, in the same place: the copy
   * stays until it has its messages, or the user presses or scrolls up. Where
   * the user went somewhere else, what is still loading there shows after a
   * moment.
   */
  stays: boolean;
  children: (hold: (scroll: HTMLElement) => void, ready: () => void) => ReactNode;
};

/** A short-lived, inert copy of the outgoing viewport while its successor opens. */
export function RoomTimelineHandoff({ stays, children }: HandoffProps) {
  const overlayRef = useRef<HTMLDivElement>(null);
  const timeoutRef = useRef<number>(undefined);
  const staysRef = useRef(stays);
  staysRef.current = stays;
  const pendingRef = useRef<{ scroll: HTMLElement; top: number }>(undefined);

  const clear = useCallback(() => {
    pendingRef.current = undefined;
    window.clearTimeout(timeoutRef.current);
    overlayRef.current?.replaceChildren();
  }, []);
  useLayoutEffect(() => clear, [clear]);
  // It takes over at its end, often while the user still scrolls down to it: more
  // of that does nothing there. A scroll up is something the user wants of it.
  const onWheel: WheelEventHandler = ({ deltaY }) => {
    if (stays && deltaY < 0) clear();
  };
  // A press reaches what is below only where that is the message one sees.
  const missedRef = useRef(false);
  const missedBeforeRef = useRef(false);
  const onPress = (event: SyntheticEvent<HTMLElement, MouseEvent | TouchEvent>) => {
    const { target, currentTarget, nativeEvent, type } = event;
    if (!(target instanceof Element) || !currentTarget.contains(target)) return;
    if (type === 'pointerdown') {
      const copy = overlayRef.current?.firstElementChild;
      const { clientX, clientY } = nativeEvent as PointerEvent;
      const seen = copy && messageSeenAt(copy, clientX, clientY);
      const below = target.closest('[data-message-id]')?.getAttribute('data-message-id');
      missedBeforeRef.current = missedRef.current;
      missedRef.current = !!copy && (!seen || seen !== below);
      clear();
    }
    // Not the click of a key, which no press came before. A double click counts
    // from its first press.
    const missed = missedRef.current || (type === 'dblclick' && missedBeforeRef.current);
    if (!missed || (type === 'click' && nativeEvent.detail === 0)) return;
    event.stopPropagation();
    // A finger can still go on to scroll.
    if (!type.startsWith('touch')) event.preventDefault();
  };
  const presses = stays && {
    onPointerDownCapture: onPress,
    onPointerUpCapture: onPress,
    onMouseDownCapture: onPress,
    onMouseUpCapture: onPress,
    onTouchStartCapture: onPress,
    onTouchEndCapture: onPress,
    onClickCapture: onPress,
    onDoubleClickCapture: onPress,
    onAuxClickCapture: onPress,
    onContextMenuCapture: onPress,
  };
  useEffect(() => {
    if (!stays) return undefined;
    const onKey = (event: KeyboardEvent) => {
      const up = UP_KEYS.has(event.key) || (event.key === ' ' && event.shiftKey);
      if (up && !editableActiveElement() && !dialogOpen()) clear();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [stays, clear]);
  // One left while the copy still stood for its messages.
  useLayoutEffect(() => {
    if (stays || !overlayRef.current?.childElementCount) return;
    window.clearTimeout(timeoutRef.current);
    timeoutRef.current = window.setTimeout(clear, HOLD_MS);
  }, [stays, clear]);

  const hold = useCallback(
    (scroll: HTMLElement) => {
      if (!scroll.clientHeight) return;
      const pending = { scroll, top: scroll.scrollTop };
      pendingRef.current = pending;
      // The next timeline's layout effect can position a cached snapshot
      // in this commit. In that case clear() cancels the copy entirely.
      queueMicrotask(() => {
        const overlay = overlayRef.current;
        if (!overlay || pendingRef.current !== pending) return;
        clear();
        const copy = scroll.cloneNode(true) as HTMLElement;
        // The copy has no live React tree or actions. Avoid loading players
        // again and keep duplicate DOM IDs out of the document.
        copy.removeAttribute('data-testid');
        copy.inert = true;
        copy.style.overflow = 'hidden';
        copy
          .querySelectorAll('iframe, audio, video, [contenteditable]')
          .forEach((el) => el.remove());
        copy.querySelectorAll('[id]').forEach((el) => el.removeAttribute('id'));
        copy.querySelectorAll('[data-item-id], [data-message-id], [data-testid]').forEach((el) => {
          const messageId = el.getAttribute('data-message-id');
          if (messageId) el.setAttribute('data-copied-message', messageId);
          el.removeAttribute('data-item-id');
          el.removeAttribute('data-message-id');
          el.removeAttribute('data-testid');
        });
        overlay.append(copy);
        copy.scrollTop = pending.top;
        if (!staysRef.current) timeoutRef.current = window.setTimeout(clear, HOLD_MS);
      });
    },
    [clear]
  );

  return (
    <Box
      grow="Yes"
      direction="Column"
      style={{ position: 'relative', minHeight: 0 }}
      onWheelCapture={onWheel}
      {...presses}
    >
      <TakeCopyAway.Provider value={clear}>{children(hold, clear)}</TakeCopyAway.Provider>
      <div
        ref={overlayRef}
        className={css.TimelineHandoff}
        style={stays ? { pointerEvents: 'none' } : undefined}
        aria-hidden
        data-testid="timeline-handoff"
        onDragStartCapture={blockDrag}
        onDragEnterCapture={blockDrag}
        onDragOverCapture={blockDrag}
        onDropCapture={blockDrag}
        onPasteCapture={(event) => {
          event.preventDefault();
          event.stopPropagation();
        }}
      />
    </Box>
  );
}
