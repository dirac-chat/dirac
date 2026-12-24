import React, {
  KeyboardEvent,
  PointerEvent,
  ReactNode,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react';
import { Avatar, Text } from 'folds';
import type { AccountSummary } from '../../../../backend/protocol.gen';
import { DrawerOrModal } from '../../../components/drawer/DrawerOrModal';
import { getMxIdLocalPart } from '../../../utils/matrix';
import { ORDER_NOT_SAVED } from './accountOrder';
import * as css from './ReorderAccounts.css';

/** How near an end of the list a dragged row scrolls it. */
const EDGE_PX = 48;
/** The fastest the list scrolls by itself, per frame. */
const MOST_SCROLL_PX = 12;

const nameOf = (summary: AccountSummary): string =>
  summary.displayName ?? getMxIdLocalPart(summary.account) ?? summary.account;

/** Six dots: the handle a row is dragged by. */
function Grip() {
  return (
    <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden fill="currentColor">
      {[6, 10, 14].flatMap((y) =>
        [7.5, 12.5].map((x) => <circle key={`${x}:${y}`} cx={x} cy={y} r="1.5" />)
      )}
    </svg>
  );
}

type Drag = {
  account: string;
  pointer: number;
  from: number;
  over: number;
  startY: number;
  startScroll: number;
  y: number;
  /** The height of a row and the gap below it. */
  pitch: number;
};

/** Where the dragged row would land: the place its middle is over. */
const overIndex = (drag: Drag, scroll: number, count: number): number => {
  const moved = drag.y - drag.startY + (scroll - drag.startScroll);
  return Math.max(0, Math.min(count - 1, drag.from + Math.round(moved / drag.pitch)));
};

type ReorderAccountsProps = {
  accounts: AccountSummary[];
  /** Moves `account` to just above `before` (the end without it). */
  onMove: (account: string, before: string | undefined) => void;
  failed: boolean;
  /** An account's picture, through that account's own media client. */
  picture: (summary: AccountSummary) => ReactNode;
  requestClose: () => void;
};

/**
 * The accounts of the rail, one row each in their order, each with a handle
 * to drag it by (at once, without a long press) or to move it with the
 * arrow keys. Every drop saves at once, as a drag on the rail does.
 */
export function ReorderAccounts({
  accounts,
  onMove,
  failed,
  picture,
  requestClose,
}: ReorderAccountsProps) {
  const listRef = useRef<HTMLDivElement>(null);
  const handles = useRef(new Map<string, HTMLButtonElement>());
  // The drag as the pointer's events see it, at once; the state draws it.
  const dragRef = useRef<Drag | undefined>(undefined);
  const [drag, setDragState] = useState<Drag>();
  const setDrag = (next: Drag | undefined) => {
    dragRef.current = next;
    setDragState(next);
  };
  const scrollRef = useRef(0);
  const [scroll, setScrollState] = useState(0);
  const setScroll = (next: number) => {
    scrollRef.current = next;
    setScrollState(next);
  };
  const [said, setSaid] = useState('');
  const [focusAfterMove, setFocusAfterMove] = useState<string>();
  const hintId = useId();
  const order = accounts.map(({ account }) => account);

  const moveTo = (account: string, to: number) => {
    const without = order.filter((entry) => entry !== account);
    onMove(account, without[to]);
    const summary = accounts.find((entry) => entry.account === account);
    if (summary) setSaid(`${nameOf(summary)}, position ${to + 1} of ${order.length}`);
  };

  // A moved handle keeps the focus.
  useEffect(() => {
    if (!focusAfterMove) return;
    handles.current.get(focusAfterMove)?.focus();
    setFocusAfterMove(undefined);
  }, [focusAfterMove, accounts]);

  // Near an end of the list, a dragged row scrolls it.
  const dragging = drag !== undefined;
  const dragY = drag?.y;
  useEffect(() => {
    const list = listRef.current;
    if (!dragging || dragY === undefined || !list) return undefined;
    let frame = 0;
    const step = () => {
      const box = list.getBoundingClientRect();
      let by = 0;
      if (dragY < box.top + EDGE_PX) {
        by = -MOST_SCROLL_PX * Math.min(1, (box.top + EDGE_PX - dragY) / EDGE_PX);
      } else if (dragY > box.bottom - EDGE_PX) {
        by = MOST_SCROLL_PX * Math.min(1, (dragY - (box.bottom - EDGE_PX)) / EDGE_PX);
      }
      if (by !== 0) {
        list.scrollTop += by;
        scrollRef.current = list.scrollTop;
        setScrollState(list.scrollTop);
      }
      frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [dragging, dragY]);

  const onPointerDown = (account: string, index: number) => (event: PointerEvent) => {
    if (dragRef.current || (event.pointerType === 'mouse' && event.button !== 0)) return;
    const row = event.currentTarget.closest<HTMLElement>('[data-reorder-row]');
    const list = listRef.current;
    if (!row || !list) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    const next = row.nextElementSibling?.getBoundingClientRect();
    const box = row.getBoundingClientRect();
    setScroll(list.scrollTop);
    setDrag({
      account,
      pointer: event.pointerId,
      from: index,
      over: index,
      startY: event.clientY,
      startScroll: list.scrollTop,
      y: event.clientY,
      pitch: next ? next.top - box.top : box.height,
    });
  };
  const onPointerMove = (event: PointerEvent) => {
    const { current } = dragRef;
    if (!current || event.pointerId !== current.pointer) return;
    const moved = { ...current, y: event.clientY };
    setDrag({ ...moved, over: overIndex(moved, scrollRef.current, order.length) });
  };
  const onPointerUp = (event: PointerEvent) => {
    const { current } = dragRef;
    if (!current || event.pointerId !== current.pointer) return;
    const to = overIndex(current, scrollRef.current, order.length);
    setDrag(undefined);
    if (to !== current.from) moveTo(current.account, to);
  };
  const onPointerCancel = (event: PointerEvent) => {
    if (dragRef.current?.pointer === event.pointerId) setDrag(undefined);
  };
  const onKeyDown = (account: string, index: number) => (event: KeyboardEvent) => {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    const to = event.key === 'ArrowUp' ? index - 1 : index + 1;
    if (to < 0 || to >= order.length) return;
    moveTo(account, to);
    setFocusAfterMove(account);
  };

  /** Where a row is drawn while another is dragged. */
  const shiftOf = (index: number): number => {
    if (!drag) return 0;
    if (index === drag.from) return drag.y - drag.startY + (scroll - drag.startScroll);
    if (drag.from < drag.over && index > drag.from && index <= drag.over) return -drag.pitch;
    if (drag.from > drag.over && index < drag.from && index >= drag.over) return drag.pitch;
    return 0;
  };

  return (
    <DrawerOrModal
      open
      requestClose={requestClose}
      scope="reorder-accounts"
      label="Reorder Accounts"
      modalFlexHeight
    >
      <div className={css.Sheet} data-testid="reorder-accounts">
        <Text className={css.Title} size="H4" as="h2">
          Reorder Accounts
        </Text>
        <div
          ref={listRef}
          className={css.List}
          role="list"
          // The sheet does not follow a finger that drags a row.
          data-vaul-no-drag
          onScroll={(event) => setScroll(event.currentTarget.scrollTop)}
        >
          {accounts.map((summary, index) => {
            const name = nameOf(summary);
            const shift = shiftOf(index);
            return (
              <div
                key={summary.account}
                role="listitem"
                className={css.Row}
                data-reorder-row
                data-account={summary.account}
                data-dragging={drag?.account === summary.account}
                style={shift ? { transform: `translateY(${shift}px)` } : undefined}
              >
                <Avatar size="300" radii="400" className={css.Picture}>
                  {picture(summary)}
                </Avatar>
                <div className={css.Names}>
                  <Text size="T400" truncate>
                    {name}
                  </Text>
                  <Text size="T200" priority="300" truncate>
                    {summary.account}
                  </Text>
                </div>
                <button
                  type="button"
                  ref={(element) => {
                    if (element) handles.current.set(summary.account, element);
                    else handles.current.delete(summary.account);
                  }}
                  className={css.Handle}
                  aria-label={`Move ${name}, position ${index + 1} of ${accounts.length}`}
                  aria-describedby={hintId}
                  aria-keyshortcuts="ArrowUp ArrowDown"
                  data-testid="reorder-handle"
                  onPointerDown={onPointerDown(summary.account, index)}
                  onPointerMove={onPointerMove}
                  onPointerUp={onPointerUp}
                  onPointerCancel={onPointerCancel}
                  onKeyDown={onKeyDown(summary.account, index)}
                >
                  <Grip />
                </button>
              </div>
            );
          })}
        </div>
        <span id={hintId} hidden>
          Drag, or use the up and down arrow keys, to move the account.
        </span>
        <span
          aria-live="polite"
          style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden' }}
        >
          {said}
        </span>
        {failed && (
          <Text className={css.Failure} size="T300" role="alert" data-testid="reorder-failure">
            {ORDER_NOT_SAVED}
          </Text>
        )}
      </div>
    </DrawerOrModal>
  );
}
