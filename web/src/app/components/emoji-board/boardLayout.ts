import type { IEmoji } from '../../plugins/emoji';
import type { PackImageReader } from '../../plugins/custom-emoji';

// Where everything in the board's list stands. It has names and items of one
// size each, so all of it is known without measuring, and only what is near
// the part in sight is drawn. All measures are in px at the default text size.

export type BoardItem = IEmoji | PackImageReader;

export type BoardGroup = {
  id: string;
  name: string;
  items: readonly BoardItem[];
  /** The items' own keys, in the same order. */
  keys: readonly string[];
  /** What a search found: it stands right under the upper edge. */
  first?: boolean;
};

/** Over a group, the space to the one before it. */
const GROUP_DISTANCE = 8;
/** Over a group's name and under its items. */
export const GROUP_PADDING = 12;
/** A name in one line; a long one takes more. */
export const NAME_HEIGHT = 24;
/** Between a group's name and its items. */
export const NAME_DISTANCE = 8;
/** Free at both sides of the items, however many are in a row. */
const SIDE_PADDING = 8;
export const EMOJI_SIZE = 48;
export const STICKER_SIZE = 112;

/** How far beyond the part in sight items are drawn; their pictures load at 600. */
const DRAWN_BEYOND = 800;

type GroupPlace = {
  group: BoardGroup;
  /** Where its part of the list begins, with the distance over it. */
  top: number;
  /** Where its own box begins. */
  boxTop: number;
  itemsTop: number;
  rows: number;
  end: number;
};

export type BoardLayout = {
  places: GroupPlace[];
  itemSize: number;
  perRow: number;
  height: number;
};

const dataOf = (item: BoardItem) => ('url' in item ? item.url : item.unicode);

export const itemKey = (data: string, shortcode: string): string => `${data} ${shortcode}`;

/** A key for each item; one that is there twice, as in two packs, gets two. */
export const itemKeys = (items: readonly BoardItem[]): string[] => {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const key = itemKey(dataOf(item), item.shortcode);
    const before = seen.get(key) ?? 0;
    seen.set(key, before + 1);
    return before === 0 ? key : `${key} ${before}`;
  });
};

/** `nameHeights` has the names that are not one line high. */
export const layoutOf = (
  groups: readonly BoardGroup[],
  width: number,
  itemSize: number,
  nameHeights?: ReadonlyMap<string, number>
): BoardLayout => {
  // The width may be a hair less than what it stands for.
  const perRow = Math.max(1, Math.floor((width - 2 * SIDE_PADDING + 0.1) / itemSize));
  let height = 0;
  const places = groups.map((group) => {
    const top = height;
    const boxTop = top + (group.first ? 0 : GROUP_DISTANCE);
    const nameHeight = nameHeights?.get(group.name) ?? NAME_HEIGHT;
    const itemsTop = boxTop + GROUP_PADDING + nameHeight + NAME_DISTANCE;
    const rows = Math.ceil(group.items.length / perRow);
    height = itemsTop + rows * itemSize + GROUP_PADDING;
    return { group, top, boxTop, itemsTop, rows, end: height };
  });
  return { places, itemSize, perRow, height };
};

/**
 * The groups of which something is in sight, by their IDs. The list stands at
 * the first one. What a search found is none of them: over it alone the list
 * stands at the group after it.
 */
export const groupsInSight = (
  { places }: BoardLayout,
  scrolled: number,
  viewHeight: number
): string[] => {
  const groups = places.filter(({ group }) => !group.first);
  // Half a pixel is lost where the browser rounds.
  const below = groups.findIndex(({ end }) => end > scrolled + 0.5);
  const first = below === -1 ? groups.length - 1 : below;
  return groups
    .filter(({ top }, index) => index === first || (index > first && top < scrolled + viewHeight))
    .map(({ group }) => group.id);
};

export type DrawnGroup = {
  place: GroupPlace;
  /** The rows left out above the drawn ones. */
  rowsBefore: number;
  /** The items drawn, by their index. */
  items: number[];
  /** Those of them outside of the drawn rows: the one with the focus and those beside it. */
  apart: number[];
};

type ItemPlace = { group: string; key: string };

/** An item and the ones before and after it, also in other groups: the keys go there next. */
const besides = (places: GroupPlace[], { group: id, key }: ItemPlace): Map<string, number[]> => {
  const full = places.map(({ group }) => group).filter(({ keys }) => keys.length > 0);
  const at = full.findIndex((group) => group.id === id);
  const index = full[at]?.keys.indexOf(key) ?? -1;
  if (index === -1) return new Map();
  const found = new Map([
    [id, [index - 1, index, index + 1].filter((one) => one in full[at].keys)],
  ]);
  if (index === 0 && at > 0) found.set(full[at - 1].id, [full[at - 1].keys.length - 1]);
  if (index === full[at].keys.length - 1 && at + 1 < full.length) found.set(full[at + 1].id, [0]);
  return found;
};

/** The groups and items to draw while `scrolled` is at the upper edge, and `held` wherever it is. */
export const drawnGroups = (
  { places, itemSize, perRow }: BoardLayout,
  scrolled: number,
  viewHeight: number,
  held?: ItemPlace
): DrawnGroup[] => {
  const kept = held ? besides(places, held) : undefined;
  return places.flatMap((place) => {
    const { group, itemsTop, rows } = place;
    // What a search found is never much, and always whole.
    const from = group.first ? 0 : scrolled - DRAWN_BEYOND;
    const to = group.first ? place.end : scrolled + viewHeight + DRAWN_BEYOND;
    const near = place.end > from && place.top < to;
    const rowAt = (y: number) => Math.min(rows, Math.max(0, Math.floor((y - itemsTop) / itemSize)));
    const rowsBefore = near ? rowAt(from) : 0;
    const start = rowsBefore * perRow;
    const end = near ? Math.min(group.items.length, (rowAt(to) + 1) * perRow) : 0;
    const items = Array.from({ length: Math.max(0, end - start) }, (_, index) => start + index);
    const apart = (kept?.get(group.id) ?? []).filter((index) => index < start || index >= end);
    if (!near && apart.length === 0) return [];
    return [{ place, rowsBefore, items: [...apart, ...items].sort((a, b) => a - b), apart }];
  });
};

/**
 * How far to scroll for what is at the upper edge to stay there when the list
 * becomes another: the first item in sight, or the next one that is left. At
 * its top the list stays at its top.
 */
export const keptScroll = (before: BoardLayout, after: BoardLayout, scrolled: number): number => {
  if (scrolled <= 0) return 0;
  const placesAfter = new Map(after.places.map((place) => [place.group.id, place]));
  const inSight = before.places.filter(({ end }) => end > scrolled);
  for (let at = 0; at < inSight.length; at += 1) {
    const { group, itemsTop } = inSight[at];
    const now = placesAfter.get(group.id);
    if (now) {
      const indexes = new Map(now.group.keys.map((key, index) => [key, index]));
      const row = Math.max(0, Math.floor((scrolled - itemsTop) / before.itemSize));
      for (let index = row * before.perRow; index < group.keys.length; index += 1) {
        const next = indexes.get(group.keys[index]);
        if (next !== undefined) {
          const y = itemsTop + Math.floor(index / before.perRow) * before.itemSize;
          const nextY = now.itemsTop + Math.floor(next / after.perRow) * after.itemSize;
          return Math.max(0, scrolled + nextY - y);
        }
      }
    }
  }
  return scrolled;
};
