import React, {
  AnimationEvent,
  ComponentProps,
  MouseEvent,
  ReactNode,
  TouchEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import { mergeProps, useFocusRing } from 'react-aria';
import { as } from 'folds';
import { MessageBase } from '../../../components/message';
import { isInteractivePressTarget, useLongPress } from '../../../hooks/useLongPress';
import { getMouseEventCords } from '../../../utils/dom';
import { dropPressSelection, userHasSelection } from '../../../utils/pressSelection';
import { doubleClickReplies } from './doubleClickReply';
import { ItemRights, MenuKind, mayReply } from './menuOffers';
import { RowBar } from './RowBar';
import { SwipeReply, SwipeReplyHandle } from './SwipeReply';
import { useItemMenu } from './useItemMenu';
import type { InTimeline } from './useSendActs';
import * as css from './styles.css';

/** How long after a touch the bar is not brought by what the browser makes of it for a mouse. */
const TOUCHED_MS = 800;

/** Whether a right click asks for the app's menu, and not for the browser's. */
export const asksForMenu = (evt: MouseEvent<HTMLElement>): boolean =>
  !evt.altKey &&
  // React tells a row of the events in what it opened, too.
  evt.currentTarget.contains(evt.target as Node) &&
  !isInteractivePressTarget(evt.target) &&
  // Selected text has a menu of its own, the browser's.
  !userHasSelection();

export type ItemRowProps = {
  place: InTimeline;
  rights: ItemRights;
  kind: Extract<MenuKind, 'message' | 'event'>;
  /** Its words are being edited: the row does nothing of its own meanwhile. */
  editing?: boolean;
  children?: ReactNode;
};

/**
 * One row of the timeline with all that is around its content: the bar over
 * it, its menu, and what a mouse, a finger and the keyboard do with it. A
 * pointer that passes over it draws nothing again: what shows then is the
 * style sheet's.
 */
export const ItemRow = as<
  'div',
  ItemRowProps & Omit<ComponentProps<typeof MessageBase>, 'selected'>
>(({ place, rights, kind, editing = false, className, children, ...props }, ref) => {
  const { item } = place;
  const row = useRef<HTMLDivElement | null>(null);
  const rowRef = useCallback(
    (element: HTMLDivElement | null) => {
      row.current = element;
      if (typeof ref === 'function') ref(element);
      // eslint-disable-next-line no-param-reassign
      else if (ref) ref.current = element;
    },
    [ref]
  );
  const swipe = useRef<SwipeReplyHandle>(null);
  const { opened, open, node } = useItemMenu(place, rights, kind);
  const { isFocusVisible, focusProps } = useFocusRing({ within: true });
  const replies = kind === 'message' && !editing && mayReply(item, rights);
  const reply = () => rights.onReply?.(item);

  // The bar is there from the first time that it can be seen, and only hidden after.
  const [barWanted, setBarWanted] = useState(false);
  if (isFocusVisible && !barWanted) setBarWanted(true);
  const touchedAt = useRef(-Infinity);
  const waiting = useRef<number>(undefined);
  useEffect(() => () => window.clearTimeout(waiting.current), []);
  const bringBar = () => {
    window.clearTimeout(waiting.current);
    const left = touchedAt.current + TOUCHED_MS - performance.now();
    if (left <= 0) setBarWanted(true);
    else {
      waiting.current = window.setTimeout(() => {
        if (row.current?.matches(':hover')) setBarWanted(true);
      }, left);
    }
  };

  const longPress = useLongPress(
    ({ x, y }) => open('menu', { x, y, width: 0, height: 0 }, 'finger'),
    {
      identity: item.id,
      disabled: editing,
    }
  );
  const openAtPointer = (evt: MouseEvent<HTMLElement>) => {
    evt.preventDefault();
    dropPressSelection();
    open('menu', getMouseEventCords(evt.nativeEvent), 'point');
  };

  const own = {
    onAnimationStart: (evt: AnimationEvent) => {
      if (evt.animationName === css.PointerCame) bringBar();
    },
    onTouchStart: (evt: TouchEvent<HTMLDivElement>) => {
      touchedAt.current = performance.now();
      swipe.current?.onTouchStart(evt);
    },
    // The menu key, or the room around the content.
    onContextMenu: (evt: MouseEvent<HTMLElement>) => {
      if (evt.target === evt.currentTarget && !editing && asksForMenu(evt)) openAtPointer(evt);
    },
    onDoubleClick: (evt: MouseEvent<HTMLElement>) => {
      if (!replies || !doubleClickReplies(evt.currentTarget, evt.target as Element)) return;
      // The word under the pointer was selected by it.
      window.getSelection()?.removeAllRanges();
      reply();
    },
  };

  return (
    <MessageBase
      tabIndex={0}
      {...mergeProps(props, focusProps, own)}
      className={className ? `${css.Row} ${className}` : css.Row}
      data-keyboard-focus={isFocusVisible || undefined}
      selected={!!opened}
      ref={rowRef}
    >
      {kind === 'message' && (
        <SwipeReply ref={swipe} identity={item.id} disabled={!replies} onReply={reply} />
      )}
      {barWanted && !editing && opened?.by !== 'finger' && (
        <RowBar
          row={row}
          place={place}
          rights={rights}
          kind={kind}
          opened={opened?.what}
          keyboardIn={isFocusVisible}
          onOpen={(what, anchor) => open(what, anchor, 'bar')}
        />
      )}
      {node}
      {/* The row itself takes the keys; what is pressed here is a part of it. */}
      {/* eslint-disable-next-line jsx-a11y/no-static-element-interactions */}
      <div
        className={barWanted ? undefined : css.PointerSense}
        {...longPress}
        onContextMenu={(evt) => {
          if (!editing && asksForMenu(evt)) openAtPointer(evt);
        }}
      >
        {children}
      </div>
    </MessageBase>
  );
});
