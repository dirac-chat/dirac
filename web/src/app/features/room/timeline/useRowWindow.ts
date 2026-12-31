import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ItemRange } from '../../../hooks/useVirtualPaginator';
import { TimelineRow } from '../timelineRows';
import { TimelineParams, LATEST_ROWS, PAGE_ROWS } from './shared';

/**
 * How many rows a room opening at its newest message mounts first. While
 * they do not fill the view, twice as many are mounted before it is drawn;
 * the rest of `LATEST_ROWS` join above them once the room has shown and the
 * page is idle. So a room with much history loaded (one opened again) shows
 * as soon as one with little.
 */
const OPENING_ROWS = 12;
/** How many rows around a row the window is moved to, to show that row. */
const AROUND_ROWS = 40;
/**
 * How many rows a window the user moved may grow to by taking the rows that
 * arrive after its end, while that end is the newest loaded row; past that
 * its ends hold, and newer rows join only as the view nears them.
 */
const PAUSED_ROWS = LATEST_ROWS + PAGE_ROWS;

type Props = {
  params: TimelineParams;
  allRows: TimelineRow[];
  live: boolean;
  /** The `id` of the message being edited. */
  editId?: string;
};

/** Which of the loaded rows are mounted. */
export const useRowWindow = (props: Props) => {
  const { params, allRows, live, editId } = props;
  // Only a window of the loaded rows is mounted, around what is on screen,
  // as in v1.9.3: the newest rows when the room opens and while the view
  // follows the room, and as the user scrolls, rows join at the edge the view
  // nears and leave at the other (`useVirtualPaginator`). A window the user
  // moved is kept by the rows at its ends, so that rows loaded or removed
  // elsewhere do not move it. Rows arriving after its end join it while that
  // end is the newest loaded row, up to `PAUSED_ROWS`; past that its ends
  // hold and newer rows join only as the view nears that edge, as in v1.9.3.
  // Around an event, the window is what was loaded around it once placed.
  // Following: the view stays at the newest message as the room grows.
  const [following, setFollowing] = useState(live);
  const followingRef = useRef(live);
  type RowWindow = { params: typeof params; first: string; last: string; toEnd: boolean };
  const [rowWindow, setRowWindow] = useState<RowWindow>();
  // While following, the rows the window took above the newest ones because
  // the view reached its older edge (a view taller than they are).
  const [followBack, setFollowBack] = useState<{ params: typeof params; rows: number }>();
  // Rows at the newest message: the opening ones until the room has shown,
  // and all of them at once when the line above the unread messages is among
  // them, which the room opens at.
  const [openedFor, setOpenedFor] = useState<typeof params>();
  const [openingFill, setOpeningFill] = useState<{ params: typeof params; rows: number }>();
  const unreadLineNear = useMemo(() => {
    for (let index = allRows.length - 1; index >= allRows.length - LATEST_ROWS; index -= 1) {
      if (index < 0) return false;
      if (allRows[index].newDivider) return true;
    }
    return false;
  }, [allRows]);
  const openingRows = openingFill?.params === params ? openingFill.rows : OPENING_ROWS;
  const latestRows = openedFor === params || unreadLineNear ? LATEST_ROWS : openingRows;
  const hasRows = allRows.length > 0;
  useEffect(() => {
    if (openedFor === params || !hasRows) return undefined;
    let idle: number | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // After the frame that shows the room, once the page is idle.
    const frame = requestAnimationFrame(() => {
      const open = () => setOpenedFor(params);
      if (typeof requestIdleCallback === 'function')
        idle = requestIdleCallback(open, { timeout: 500 });
      else timer = setTimeout(open, 50);
    });
    return () => {
      cancelAnimationFrame(frame);
      if (idle !== undefined) cancelIdleCallback(idle);
      clearTimeout(timer);
    };
  }, [openedFor, params, hasRows]);
  const allRowsRef = useRef(allRows);
  allRowsRef.current = allRows;
  const rangeRef = useRef<ItemRange>({ start: 0, end: 0 });
  const range = useMemo<ItemRange>(() => {
    const count = allRows.length;
    const indexOf = (id: string) => allRows.findIndex((row) => row.item.id === id);
    const own = rowWindow?.params === params ? rowWindow : undefined;
    let next: ItemRange;
    if (live && following) {
      const back = followBack?.params === params ? followBack.rows : 0;
      next = { start: Math.max(0, count - latestRows - back), end: count };
      // The message being edited stays mounted while the view follows.
      const edited = editId
        ? allRows.findIndex(
            (row) => row.item.id === editId || !!row.images?.some((image) => image.id === editId)
          )
        : -1;
      if (edited >= 0 && edited < next.start) next = { start: edited, end: count };
    } else if (!own) {
      next = { start: live ? Math.max(0, count - latestRows) : 0, end: count };
    } else {
      const first = indexOf(own.first);
      const last = indexOf(own.last);
      const previous = rangeRef.current;
      const start = first >= 0 ? first : Math.min(previous.start, count);
      let end = last >= 0 ? last + 1 : Math.min(previous.end, count);
      if (own.toEnd) end = Math.min(count, Math.max(end, start + PAUSED_ROWS));
      next = { start: Math.min(start, end), end };
    }
    return next;
  }, [allRows, rowWindow, followBack, params, live, following, editId, latestRows]);
  rangeRef.current = range;
  const rows = useMemo(
    () =>
      range.start > 0 || range.end < allRows.length
        ? allRows.slice(range.start, range.end)
        : allRows,
    [allRows, range]
  );
  const setRange = useCallback(
    (next: ItemRange) => {
      const all = allRowsRef.current;
      const start = Math.max(0, Math.min(next.start, all.length));
      const end = Math.max(start, Math.min(next.end, all.length));
      if (end === start) return;
      if (live && followingRef.current) {
        // Following, the window stays the newest rows; it grows back only.
        // The view reached the older edge of the opening rows: all of them.
        setOpenedFor(params);
        const back = all.length - LATEST_ROWS - start;
        if (back <= 0) return;
        setFollowBack((current) =>
          current?.params === params && current.rows >= back ? current : { params, rows: back }
        );
        return;
      }
      const wanted: RowWindow = {
        params,
        first: all[start].item.id,
        last: all[end - 1].item.id,
        toEnd: end === all.length,
      };
      // The same window again changes nothing.
      setRowWindow((current) =>
        current &&
        current.params === wanted.params &&
        current.first === wanted.first &&
        current.last === wanted.last &&
        current.toEnd === wanted.toEnd
          ? current
          : wanted
      );
    },
    [params, live]
  );
  /**
   * Moves the window to the rows around one, so that it is mounted. The view
   * no longer follows the newest message then: it goes to that row.
   */
  const showRowsAround = useCallback(
    (index: number) => {
      followingRef.current = false;
      setFollowing(false);
      setRange({ start: index - AROUND_ROWS, end: index + AROUND_ROWS + 1 });
    },
    [setRange]
  );

  return {
    following,
    setFollowing,
    followingRef,
    rowWindow,
    setRowWindow,
    setFollowBack,
    setOpeningFill,
    latestRows,
    allRowsRef,
    range,
    rangeRef,
    rows,
    setRange,
    showRowsAround,
  };
};

export type TimelineWindow = ReturnType<typeof useRowWindow>;
