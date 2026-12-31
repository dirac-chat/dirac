import { scrollToBottom, scrollWithRows } from '../../utils/dom';

/**
 * Where a timeline's view is, and how it keeps its place while rows join,
 * leave or change their height around it.
 *
 * Usually that is a matter of the scroll position: it is moved by as much as
 * the row being read has moved. On an iPhone or iPad this cannot be done while
 * a flick runs on. The system moves the view along a track of its own then, and
 * one frame after the page has set a position, or WebKit's own scroll
 * anchoring has, the view is back on that track: it jumps by all that was
 * added above it, reaches the top again, more is added, and so on.
 *
 * There the timeline is laid out from its bottom (`column-reverse`, with the
 * rows in their usual order in the one child it has): the position counts from
 * the bottom, and rows above can come and grow without any change to it. What
 * changes below the row being read is taken up by the space under the rows
 * instead (`space`), and turned into a scroll position once the view rests.
 *
 * On a Mac WebKit does take the move of the view while it scrolls, but
 * what it scrolled just before is told to the page only after that: the
 * position is the one from before the move then. The next scroll puts it right,
 * a frame later or, if the wheel has just stopped, not at all. Nothing is to
 * be read from it meanwhile (`late`), how far a row has moved is taken from the
 * rows alone, and once the view rests the page's position is set to the
 * view's.
 *
 * A message one jumped to can be here before those around it, with too little
 * above or below it to be scrolled to its place. The view is given room there
 * (`putAt`): the message shows where it stays, and the others come into the room.
 */

/** Some browsers do not say when a scroll has ended: it has after this long. */
const REST_MS = 150;
/** The same where they do, should that be missed. */
const REST_MISSED_MS = 1500;
/** How many rows not mounted, at most, get their room below the mounted ones. */
const ROOM_ROWS = 160;
/** A move of the view by less than this is not waited for. */
const FAR = 200;
/** After a turn of the wheel the view can still scroll for this long, on a busy page too. */
const WHEEL_MS = 3000;
/** How long after a move its position can still come late, and for how many frames of a busy page. */
const LATE_MS = 100;
const LATE_FRAMES = 8;
/** The view rests once it stood still for as many frames. */
const REST_FRAMES = 4;
/** Taller than all rows: keeps the scroll range while rows are exchanged. */
const BRACE = '1000000px';

export type RowPlace = {
  /** From the top of the view to the top of the row. */
  top: number;
  /**
   * Where the row is among the rows: changed by them alone, not by scrolling.
   * From the bottom, where it would be with the view at the end of the rows
   * and no space below them, so not by that becoming a scroll position either.
   */
  laid: number;
  /**
   * Counted from the bottom, how far up the view was: at most to the end of
   * the rows, beyond which it can be pulled for a moment on an iPhone or iPad.
   */
  up: number;
};

/**
 * The height for the space below the rows once the view rests. With no rows
 * left out below there is none. Else it stays as it is, the height of the rows
 * that left; if there is less than half of what they need, it is estimated.
 */
export const spaceAtRest = (space: number, rowsBelow: number, rowHeight: number): number => {
  if (rowsBelow <= 0) return 0;
  const needed = Math.round(Math.min(rowsBelow, ROOM_ROWS) * rowHeight);
  return space < needed / 2 ? needed : space;
};

/**
 * A far move of the view by the page, what the wheel has turned since, and
 * which way it last did (negative: up).
 */
export type FarMove = { from: number; to: number; turned: number; way: number };

/**
 * Whether a position is told late: it goes on from where the view was before
 * the move, the way the wheel turns, and not from where it was moved to. A
 * quick scroll can soon be back near the old place, so what the wheel has
 * turned since counts.
 */
export const isTooLate = (at: number, move: FarMove, end: number): boolean => {
  const { from, to, turned, way } = move;
  if (way < 0 ? at > from + 1 : at < from - 1) return false;
  const after = (start: number) => Math.min(end, Math.max(0, start + turned));
  return Math.abs(at - after(from)) < Math.abs(at - after(to));
};

/** A far move, and when it was made. */
type WatchedMove = FarMove & { since: number };

export class TimelinePlace {
  /** Rows loaded but not mounted below the mounted ones. */
  rowsBelow = 0;

  private scroll?: HTMLElement;

  private content?: HTMLElement;

  private spaceElement?: HTMLElement;

  /** Below the rows; negative: how much of them is out of reach at the bottom. */
  private space = 0;

  private aboveElement?: HTMLElement;

  private belowElement?: HTMLElement;

  /** Room for rows still to come around a message: see `putAt`. */
  private roomAbove = 0;

  private below = 0;

  private finger = false;

  private scrolling = false;

  private restTimer?: number;

  private restFrame?: number;

  private haltFrame?: number;

  private wheelAt = -Infinity;

  private wheelWay = 0;

  /**
   * The far moves of the view to where it is now, the last one first, while the
   * position can still be late: it can be the one from before any of them.
   */
  private moved?: { moves: WatchedMove[]; seen: boolean; frame: number };

  /** Whether the position counts from the bottom. */
  readonly fromBottom: boolean;

  private readonly tellsLate: boolean;

  /** Told as the position is set at rest, from and to where, while nothing in view moves. */
  onSettled?: (from: number, to: number) => void;

  /** Told once the position is right again after it was found late. */
  onKnown?: () => void;

  constructor(fromBottom: boolean, tellsLate = false) {
    this.fromBottom = fromBottom;
    this.tellsLate = tellsLate && !fromBottom;
  }

  /** Follows the scroller until the returned function is called. */
  attach(scroll: HTMLElement, content: HTMLElement): () => void {
    this.scroll = scroll;
    this.content = content;
    if (!this.fromBottom) {
      if (!this.tellsLate) return () => undefined;
      const onWheel = (event: WheelEvent) => {
        if (event.deltaY === 0) return;
        this.wheelAt = performance.now();
        this.wheelWay = event.deltaY;
        this.moved?.moves.forEach((move) => {
          move.turned += event.deltaY;
          move.way = event.deltaY;
        });
      };
      scroll.addEventListener('wheel', onWheel, { passive: true });
      return () => {
        scroll.removeEventListener('wheel', onWheel);
        this.forgetMove();
      };
    }
    const onTouch = (event: TouchEvent) => {
      this.finger = event.touches.length > 0;
      if (!this.finger) this.waitForRest();
    };
    // A row can leave the timeline under the finger. The end of the touch is
    // told to that row alone then.
    const onTouchStart = (event: TouchEvent) => {
      onTouch(event);
      event.target?.addEventListener('touchend', onTouch as EventListener, { once: true });
      event.target?.addEventListener('touchcancel', onTouch as EventListener, { once: true });
    };
    const onScroll = () => {
      this.scrolling = true;
      this.waitForRest();
    };
    const onEnd = () => this.restSoon();
    scroll.addEventListener('touchstart', onTouchStart, { passive: true });
    scroll.addEventListener('touchend', onTouch, { passive: true });
    scroll.addEventListener('touchcancel', onTouch, { passive: true });
    scroll.addEventListener('scroll', onScroll, { passive: true });
    scroll.addEventListener('scrollend', onEnd);
    return () => {
      scroll.removeEventListener('touchstart', onTouchStart);
      scroll.removeEventListener('touchend', onTouch);
      scroll.removeEventListener('touchcancel', onTouch);
      scroll.removeEventListener('scroll', onScroll);
      scroll.removeEventListener('scrollend', onEnd);
      window.clearTimeout(this.restTimer);
      if (this.restFrame !== undefined) cancelAnimationFrame(this.restFrame);
      if (this.haltFrame !== undefined) cancelAnimationFrame(this.haltFrame);
      this.goOn();
      this.finger = false;
      this.scrolling = false;
    };
  }

  /**
   * Ends a flick that still runs on, for the view to go somewhere else: what
   * cannot be scrolled has no momentum.
   */
  halt() {
    const { scroll } = this;
    this.forgetMove();
    if (!this.fromBottom || !scroll || !this.scrolling || this.haltFrame !== undefined) return;
    scroll.style.overflowY = 'hidden';
    this.haltFrame = requestAnimationFrame(() => {
      this.haltFrame = requestAnimationFrame(() => {
        this.goOn();
      });
    });
  }

  private goOn() {
    this.haltFrame = undefined;
    if (this.scroll) this.scroll.style.overflowY = '';
  }

  /** The element that is the space below the rows. */
  readonly spaceRef = (element: HTMLElement | null) => {
    this.spaceElement = element ?? undefined;
    this.showSpace();
  };

  /** The elements that are the room above and below the rows. */
  readonly aboveRef = (element: HTMLElement | null) => {
    this.aboveElement = element ?? undefined;
    this.showRoom();
  };

  readonly belowRef = (element: HTMLElement | null) => {
    this.belowElement = element ?? undefined;
    this.showRoom();
  };

  /** The room below the rows. Counted from the bottom it is part of `space`. */
  get roomBelow(): number {
    return this.below;
  }

  /**
   * Puts a row `top` px below the top of the view, or as near to it as it can
   * go. Where the rows do not reach far enough, at most so much room is made
   * `above` and `below` them; what was made before and is not needed goes.
   */
  putAt(row: HTMLElement, top: number, above: number, below: number) {
    const { scroll } = this;
    if (!scroll) return;
    if (!this.fromBottom) {
      this.roomAbove = 0;
      this.below = 0;
      this.showRoom();
    }
    const off = () => this.of(row).top - top;
    scroll.scrollTop += off();
    const low = Math.min(off(), below);
    if (low >= 1) {
      this.below += low;
      if (this.fromBottom) this.setSpace(this.space + low);
      else this.showRoom();
      scroll.scrollTop += off();
    }
    const high = Math.min(-off(), above);
    if (high >= 1) {
      this.roomAbove += high;
      this.showRoom();
      scroll.scrollTop += off();
    }
    if (this.fromBottom) this.below = this.roomInView();
    this.trimRoom();
  }

  /** How much of the room below the rows is in view, counted from the bottom. */
  private roomInView(): number {
    const { scroll } = this;
    return scroll ? Math.min(this.below, Math.max(0, this.space + scroll.scrollTop)) : 0;
  }

  /** Takes away the room that is out of view. Nothing in view moves. */
  trimRoom() {
    const { scroll } = this;
    if (!scroll || !(this.roomAbove || this.below)) return;
    // Counted from the bottom, the space there is trimmed at rest (`settle`).
    if (this.below && !this.fromBottom) {
      const hidden = scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop;
      // The height of the rows is told in whole pixels.
      const left = this.below - Math.max(0, Math.floor(hidden) - 1);
      this.below = left <= 2 ? 0 : Math.min(this.below, left);
      this.showRoom();
    }
    const over = this.belowStart();
    if (this.roomAbove && over >= 0) {
      const by = this.roomAbove;
      this.roomAbove = 0;
      this.showRoom();
      if (!this.fromBottom) scrollWithRows(scroll, -by);
    }
  }

  private showRoom() {
    if (this.aboveElement) this.aboveElement.style.height = `${this.roomAbove}px`;
    if (this.belowElement && !this.fromBottom) this.belowElement.style.height = `${this.below}px`;
  }

  /** Whether the user has the view in motion, by finger or by a flick. */
  get moving(): boolean {
    return this.finger || this.scrolling;
  }

  /** Whether the view was just moved far, and the position may be told late. */
  get unsure(): boolean {
    return !!this.moved;
  }

  /** Whether the position is still the one from before the view was moved. */
  get late(): boolean {
    const late = !!this.untold();
    if (late && this.moved) this.moved.seen = true;
    return late;
  }

  /** The move that the position does not tell of yet. */
  private untold(): WatchedMove | undefined {
    const { scroll, moved } = this;
    if (!scroll || !moved) return undefined;
    const end = scroll.scrollHeight - scroll.clientHeight;
    return moved.moves.find((move) => isTooLate(scroll.scrollTop, move, end));
  }

  /**
   * After the page moved the view from there: its position can come late if it
   * scrolls. So it can still for the `earlier` moves, which now lead here, too.
   */
  private watchMove(from: number, earlier: WatchedMove[] = []) {
    const to = this.scroll?.scrollTop ?? from;
    const since = performance.now();
    const moves = earlier
      .filter((move) => since - move.since < LATE_MS)
      .map((move) => ({ ...move, to }));
    if (Math.abs(to - from) >= FAR)
      moves.unshift({ from, to, turned: 0, way: this.wheelWay, since });
    if (since - this.wheelAt >= WHEEL_MS || moves.length === 0) return;
    const moved = { moves, seen: !!this.moved?.seen, frame: 0 };
    this.forgetMove();
    this.moved = moved;
    const until = since + LATE_MS;
    let last: number | undefined;
    let still = 0;
    let frames = 0;
    const next = () => {
      const { scroll } = this;
      if (!scroll) return;
      frames += 1;
      const at = scroll.scrollTop;
      still = at === last ? still + 1 : 0;
      last = at;
      const { late } = this;
      const untold = this.untold();
      const early = frames < LATE_FRAMES || performance.now() < until;
      if (early || (late && still < REST_FRAMES)) {
        moved.frame = requestAnimationFrame(next);
        return;
      }
      this.moved = undefined;
      if (untold) scroll.scrollTop = at + untold.to - untold.from;
      if (moved.seen) this.onKnown?.();
    };
    moved.frame = requestAnimationFrame(next);
  }

  private forgetMove() {
    if (this.moved) cancelAnimationFrame(this.moved.frame);
    this.moved = undefined;
  }

  /** From the top of the mounted rows to the top of the view. */
  belowStart(): number {
    const { scroll } = this;
    if (!scroll) return 0;
    if (!this.fromBottom) return scroll.scrollTop - this.roomAbove;
    return scroll.scrollHeight - scroll.clientHeight + scroll.scrollTop - this.roomAbove;
  }

  /** From the bottom of the view to the end of the mounted rows. */
  aboveEnd(): number {
    const { scroll } = this;
    if (!scroll) return 0;
    if (!this.fromBottom)
      return scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight - this.below;
    return -scroll.scrollTop - this.space;
  }

  /**
   * To the end of the rows. With `keepsScroll` only by as much as they grew or
   * shrank: what the user has begun to scroll meanwhile, and the browser has
   * not told yet, goes on.
   */
  toEnd(keepsScroll = false) {
    const { scroll } = this;
    if (!scroll) return;
    this.roomAbove = 0;
    this.below = 0;
    this.showRoom();
    if (!this.fromBottom) {
      const from = scroll.scrollTop;
      const by = scroll.scrollHeight - scroll.clientHeight - from;
      // Already there: a move just made is still watched, its position can yet come late.
      if ((keepsScroll || this.moved) && Math.abs(by) < 1) return;
      const earlier = this.late ? [] : this.moved?.moves;
      this.forgetMove();
      if (keepsScroll) scrollWithRows(scroll, by);
      else scrollToBottom(scroll, 'instant');
      this.watchMove(from, earlier);
      return;
    }
    this.setSpace(0);
    if (scroll.scrollTop !== 0) scroll.scrollTop = 0;
  }

  of(row: HTMLElement): RowPlace {
    const { scroll, content } = this;
    if (!scroll || !content) return { top: 0, laid: 0, up: 0 };
    const box = row.getBoundingClientRect();
    const top = box.top - scroll.getBoundingClientRect().top;
    if (!this.fromBottom) {
      return { top, laid: box.top - content.getBoundingClientRect().top, up: 0 };
    }
    const toEnd = content.getBoundingClientRect().bottom - box.top;
    return {
      top,
      laid: scroll.clientHeight - toEnd + Math.max(0, this.space),
      up: Math.min(-scroll.scrollTop, scroll.scrollHeight - scroll.clientHeight),
    };
  }

  /** How far the row was moved since `then` by anything but scrolling. */
  movedSince(then: RowPlace, row: HTMLElement): number {
    const now = this.of(row);
    const byRows = this.fromBottom
      ? !this.cutShort(then)
      : this.tellsLate && (this.late || !this.atEdge());
    return byRows ? now.laid - then.laid : now.top - then.top;
  }

  /**
   * Counted from the bottom: whether the rows end before where the view was
   * then, so that the browser itself moved it to that end.
   */
  private cutShort(then: RowPlace): boolean {
    const { scroll } = this;
    if (!scroll) return false;
    const end = scroll.scrollHeight - scroll.clientHeight;
    return then.up > end + 1 && -scroll.scrollTop >= end - 1;
  }

  /** At the end of the rows the browser itself may have moved the view: they got shorter. */
  private atEdge(): boolean {
    const { scroll } = this;
    return !!scroll && scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop < 1;
  }

  /** Brings the rows back up by `by` px (down if negative), as they were. */
  moveBack(by: number) {
    const { scroll } = this;
    if (!scroll) return;
    if (!this.fromBottom) {
      const from = scroll.scrollTop;
      scrollWithRows(scroll, by);
      this.watchMove(from);
      return;
    }
    if (this.moving || (this.rowsBelow > 0 && this.space + by >= 0)) {
      this.setSpace(this.space + by);
      return;
    }
    scroll.scrollTop += by;
  }

  /**
   * Before rows are exchanged: the range that can be scrolled does not get
   * shorter meanwhile, which would move the view. Until `release`.
   */
  brace() {
    if (this.fromBottom && this.content) this.content.style.minHeight = BRACE;
  }

  release() {
    if (this.fromBottom && this.content) this.content.style.minHeight = '100%';
  }

  /** At rest, the space below the rows is what it should be again. */
  settle() {
    const { scroll, content } = this;
    if (!this.fromBottom || this.moving || !scroll || !content) return;
    const rows = content.querySelectorAll('[data-item-id]').length;
    const height = rows ? (content.offsetHeight - Math.max(0, this.space)) / rows : 0;
    // Of the room below the rows, what is in view stays.
    this.below = this.roomInView();
    const space = Math.max(spaceAtRest(this.space, this.rowsBelow, height), this.below);
    const by = space - this.space;
    if (Math.abs(by) < 1) return;
    const from = scroll.scrollTop;
    this.setSpace(space);
    scroll.scrollTop = from - by;
    this.onSettled?.(from, scroll.scrollTop);
  }

  private setSpace(space: number) {
    if (space === this.space) return;
    this.space = space;
    this.showSpace();
    if (this.content) this.content.style.marginBottom = space < 0 ? `${space}px` : '';
  }

  private showSpace() {
    if (this.spaceElement) this.spaceElement.style.height = `${Math.max(0, this.space)}px`;
  }

  private waitForRest() {
    window.clearTimeout(this.restTimer);
    const says = 'onscrollend' in window && this.scrolling;
    this.restTimer = window.setTimeout(() => this.restSoon(), says ? REST_MISSED_MS : REST_MS);
  }

  /** At rest, unless the view still moves in the next two frames. */
  private restSoon() {
    if (this.restFrame !== undefined) cancelAnimationFrame(this.restFrame);
    const at = this.scroll?.scrollTop;
    this.restFrame = requestAnimationFrame(() => {
      this.restFrame = requestAnimationFrame(() => {
        this.restFrame = undefined;
        if (this.scroll?.scrollTop !== at) {
          this.waitForRest();
          return;
        }
        this.scrolling = false;
        window.clearTimeout(this.restTimer);
        this.settle();
      });
    });
  }
}
