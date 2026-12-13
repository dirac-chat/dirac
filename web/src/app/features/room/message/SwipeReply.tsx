import React, {
  Ref,
  TouchEvent as ReactTouchEvent,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { Icon, Icons } from 'folds';
import { getTouchGesture } from '../../../utils/timelineTouch';
import {
  SWIPE_START,
  SwipeReplyState,
  swipeMoved,
  swipeProgress,
  takesSidewaysTouch,
} from '../../../utils/swipeReply';
import * as css from './SwipeReply.css';

const SPRING_MS = 220;
const SPRING = `transform ${SPRING_MS}ms cubic-bezier(0.2, 0.8, 0.2, 1)`;
/** A row that itself moved this far, in pixels, is being scrolled. */
const SCROLLED_PX = 8;
/** Taller messages show the icon beside the finger instead of at their middle. */
const TALL_ROW_PX = 120;
const ICON_MARGIN_PX = 24;

/** A tick to feel, where the device and the browser have one. */
const tick = () => {
  if (navigator.userActivation && !navigator.userActivation.hasBeenActive) return;
  navigator.vibrate?.(15);
};

type Swipe = {
  row: HTMLElement;
  state: SwipeReplyState;
  /** Where the icon is in the row, in pixels from its top. */
  iconTop: number;
  /** Stops following the finger. */
  letGo: () => void;
};

export type SwipeReplyHandle = {
  /** A finger came down on the message's row. */
  onTouchStart: (event: ReactTouchEvent<HTMLElement>) => void;
};

type SwipeReplyProps = {
  ref: Ref<SwipeReplyHandle>;
  /** The message in the row. */
  identity: string;
  /** The message cannot be answered, so it does not move. */
  disabled: boolean;
  onReply: () => void;
};

/**
 * Answers a message that is swiped to the left: its row follows the finger,
 * with the icon of a reply in the space it leaves, and springs back when the
 * finger is let go. It goes inside the row it moves.
 *
 * The row is moved with a transform alone, outside of React, so no message
 * renders again and the timeline keeps its layout and its scroll position.
 * Scrolling stays the browser's: the row's `touch-action` gives it every
 * vertical movement, and a row that scrolls goes back to its place.
 */
export function SwipeReply({ ref, identity, disabled, onReply }: SwipeReplyProps) {
  const [shown, setShown] = useState(false);
  const iconRef = useRef<HTMLDivElement>(null);
  const swipeRef = useRef<Swipe>(undefined);
  const clearRef = useRef<() => void>(undefined);
  const onReplyRef = useRef(onReply);
  useLayoutEffect(() => {
    onReplyRef.current = onReply;
  }, [onReply]);

  const paint = useCallback(() => {
    const swipe = swipeRef.current;
    if (!swipe) return;
    const { row, state, iconTop } = swipe;
    row.style.transform = `translateX(${-state.offset}px)`;
    const icon = iconRef.current;
    if (!icon) return;
    icon.style.top = `${iconTop}px`;
    // The icon is in the row but stays where it is while the row moves away.
    icon.style.transform = `translateX(${state.offset}px)`;
    icon.style.setProperty(css.SwipeProgress, String(swipeProgress(state.offset)));
    icon.dataset.armed = String(state.armed);
  }, []);
  // The icon is mounted by the first movement; it is in place before it shows.
  useLayoutEffect(() => {
    if (shown) paint();
  }, [shown, paint]);

  /** Puts the row back, with a spring unless it is to happen at once. */
  const end = useCallback((spring: boolean) => {
    const swipe = swipeRef.current;
    if (!swipe) return;
    swipeRef.current = undefined;
    swipe.letGo();
    if (swipe.state.phase !== 'swiping') return;
    const { row } = swipe;
    const icon = iconRef.current;
    const clear = () => {
      clearRef.current = undefined;
      row.style.transition = '';
      row.style.transform = '';
      setShown(false);
    };
    if (!spring || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      clear();
      return;
    }
    row.style.transition = SPRING;
    row.style.transform = 'translateX(0)';
    if (icon) {
      // The same movement the other way round, which keeps it still.
      icon.style.transition = SPRING;
      icon.style.transform = 'translateX(0)';
      icon.dataset.leaving = 'true';
    }
    const timer = window.setTimeout(clear, SPRING_MS);
    clearRef.current = () => {
      window.clearTimeout(timer);
      clear();
    };
  }, []);

  useEffect(
    () => () => {
      end(false);
      clearRef.current?.();
    },
    [end, identity, disabled]
  );

  const onTouchStart = useCallback(
    (event: ReactTouchEvent<HTMLElement>) => {
      end(false);
      clearRef.current?.();
      const row = event.currentTarget;
      // An element of HTML or of a drawing; both hand out touch events alike.
      const target = event.target as HTMLElement;
      const touch = event.touches[0];
      if (
        disabled ||
        event.touches.length !== 1 ||
        !touch ||
        !(target instanceof Element) ||
        // React events from portals come through their logical parent too.
        !row.contains(target)
      ) {
        return;
      }
      const press = getTouchGesture(event.nativeEvent);
      const { identifier, clientX, clientY } = touch;
      let rowTop = 0;

      const move = (evt: TouchEvent) => {
        const swipe = swipeRef.current;
        if (!swipe) return;
        const finger = evt.touches[0];
        // A second finger, or a long press that already opened its menu.
        if (evt.touches.length !== 1 || finger.identifier !== identifier || press?.held) {
          end(true);
          return;
        }
        const before = swipe.state;
        swipe.state = swipeMoved(before, finger.clientX - clientX, finger.clientY - clientY);
        if (swipe.state === before) return;
        if (swipe.state.phase === 'released') {
          end(false);
          return;
        }
        if (before.phase === 'pending') {
          if (takesSidewaysTouch(target, row)) {
            swipe.state = { ...swipe.state, phase: 'released' };
            end(false);
            return;
          }
          const rect = row.getBoundingClientRect();
          rowTop = rect.top;
          swipe.iconTop =
            rect.height <= TALL_ROW_PX
              ? rect.height / 2
              : Math.min(
                  rect.height - ICON_MARGIN_PX,
                  Math.max(ICON_MARGIN_PX, clientY - rect.top)
                );
          setShown(true);
        }
        paint();
        if (swipe.state.armed && !before.armed) tick();
      };
      const lift = () => {
        const answer = !!swipeRef.current?.state.armed;
        end(true);
        if (answer) onReplyRef.current();
      };
      // The browser or the system took the gesture: it scrolls, or it is the
      // system's back gesture.
      const cancel = () => end(true);
      const scrolled = () => {
        if (swipeRef.current?.state.phase !== 'swiping') return;
        if (Math.abs(row.getBoundingClientRect().top - rowTop) > SCROLLED_PX) end(true);
      };

      // Touches stay with the element they began on, also when that is taken
      // out of the page: it is followed itself, not the row or the document.
      const doc = row.ownerDocument;
      const passive = { passive: true } as const;
      const capture = { capture: true, passive: true } as const;
      target.addEventListener('touchmove', move, passive);
      target.addEventListener('touchend', lift, passive);
      target.addEventListener('touchcancel', cancel, passive);
      doc.addEventListener('scroll', scrolled, capture);
      doc.addEventListener('visibilitychange', cancel);
      // The touch that is starting now is on its way to the document still.
      const second = (evt: TouchEvent) => {
        if (evt.touches.length > 1) end(true);
      };
      doc.addEventListener('touchstart', second, capture);
      swipeRef.current = {
        row,
        state: SWIPE_START,
        iconTop: 0,
        letGo: () => {
          target.removeEventListener('touchmove', move);
          target.removeEventListener('touchend', lift);
          target.removeEventListener('touchcancel', cancel);
          doc.removeEventListener('scroll', scrolled, true);
          doc.removeEventListener('visibilitychange', cancel);
          doc.removeEventListener('touchstart', second, true);
        },
      };
    },
    [disabled, end, paint]
  );
  useImperativeHandle(ref, () => ({ onTouchStart }), [onTouchStart]);

  if (!shown) return null;
  return (
    <div ref={iconRef} className={css.SwipeReplySlot} data-testid="swipe-reply" aria-hidden>
      <span className={css.SwipeReplyIcon}>
        <Icon src={Icons.ReplyArrow} size="200" />
      </span>
    </div>
  );
}
