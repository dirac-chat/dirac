import type { SpaceGroup, SpaceLink } from './spaceTree';

/*
 * Where rooms and groups stand, and the `order` texts that say so. A space
 * sorts what it lists by them: characters from space to `~`, at most 50,
 * compared one by one, those without a text last.
 */

const FIRST = 0x20;
const LAST = 0x7e;
const LONGEST = 50;
/** One more than the highest digit: what an open end counts as. */
const END = LAST - FIRST + 2;

/** The n-th character as a digit from 1; 0 where the text has ended. */
const digit = (text: string, at: number) =>
  at < text.length ? text.charCodeAt(at) - FIRST + 1 : 0;
const character = (value: number) => String.fromCharCode(value + FIRST - 1);

export const isOrder = (order: unknown): order is string =>
  typeof order === 'string' && /^[\x20-\x7e]{0,50}$/.test(order);

/**
 * A text that sorts after `low` and before `high`, as short as can be; no
 * `low` is the very beginning, no `high` the very end. `undefined` when
 * nothing fits between them.
 */
export const between = (low: string | undefined, high: string | undefined): string | undefined => {
  const from = low ?? '';
  let open = high === undefined;
  let made = '';
  while (made.length < LONGEST) {
    const at = made.length;
    const a = digit(from, at);
    const b = open ? END : digit(high as string, at);
    if (b < a) return undefined;
    // Nothing sorts before a text that is one space: none is made to end in one.
    if (b - a > 2 || (b - a > 1 && a > 0)) return made + character(a + Math.ceil((b - a) / 2));
    // Nothing between the two characters: the lower one stays, and what
    // comes after it only has to be higher than the rest of `low`.
    if (b > a && (a > 0 || b > 1)) open = true;
    if (b === 0) return undefined;
    made += character(a || 1);
  }
  return undefined;
};

/** `count` texts in rising order between two others. */
export const orderTexts = (
  low: string | undefined,
  high: string | undefined,
  count: number
): string[] | undefined => {
  if (count === 0) return [];
  const middle = between(low, high);
  if (middle === undefined) return undefined;
  const before = Math.floor((count - 1) / 2);
  const left = orderTexts(low, middle, before);
  const right = orderTexts(middle, high, count - 1 - before);
  return left && right && [...left, middle, ...right];
};

const orderOf = (link: SpaceLink | undefined) => (isOrder(link?.order) ? link?.order : undefined);

const inTime = (a: SpaceLink, b: SpaceLink) =>
  a.ts < b.ts || (a.ts === b.ts && a.roomId < b.roomId);

/** A new order for one link; `parentId` is the space whose event says it. */
export type OrderChange = { parentId: string; roomId: string; order: string | undefined };

/**
 * What has to change for `links` to sort as they stand here, after the one at
 * `moved` was put where it is: its own order, and those of others only where
 * there is no room between its neighbors, or where they have none to be told
 * apart by. `undefined` when that takes a change in a space where `may` says no.
 */
export const orderChanges = (
  links: readonly SpaceLink[],
  moved: number,
  may: (parentId: string) => boolean = () => true
): OrderChange[] | undefined => {
  const own = links[moved];
  if (!own || !may(own.parentId)) return undefined;
  const change = (link: SpaceLink, order: string | undefined): OrderChange => ({
    parentId: link.parentId,
    roomId: link.roomId,
    order,
  });
  const before = links[moved - 1];
  const after = links[moved + 1];

  // Among those that sort by when they were listed, at the place its own date
  // gives it: it needs no order at all.
  if (
    orderOf(after) === undefined &&
    (orderOf(before) !== undefined || !before || inTime(before, own)) &&
    (!after || inTime(own, after))
  ) {
    return own.order === undefined ? [] : [change(own, undefined)];
  }

  // The links from `first` to `last` get new orders between the two around
  // them. Those without an order that stand before it come along: without one
  // they would sort behind it.
  const renumbered = (first: number, last: number): OrderChange[] | undefined => {
    const texts = orderTexts(orderOf(links[first - 1]), orderOf(links[last + 1]), last - first + 1);
    if (texts) {
      return texts
        .map((order, index) => change(links[first + index], order))
        .filter(({ order }, index) => order !== links[first + index].order);
    }
    // No room: one more on each side that has a bound makes some.
    if (first === 0 && last === links.length - 1) return undefined;
    return renumbered(
      Math.max(first - 1, 0),
      orderOf(links[last + 1]) === undefined ? last : last + 1
    );
  };
  let first = moved;
  while (first > 0 && orderOf(links[first - 1]) === undefined) first -= 1;
  const changes = renumbered(first, moved);
  return changes?.every(({ parentId }) => may(parentId)) ? changes : undefined;
};

/** What a move takes from one place of the page and puts into another. */
export type Move = {
  roomId: string;
  /** The space that lists it now. */
  from: string;
  /** The space whose group it goes into; the same one for a group. */
  to: string;
  /** Whether it is a whole group, which moves among the groups. */
  group: boolean;
  /** What it stands before; `undefined` at the end. */
  before: string | undefined;
};

/** A move that can be made: how the page looks then, and what is to be written. */
export type Arranged = { groups: SpaceGroup[]; changes: OrderChange[] };

const withOrders = (
  links: readonly SpaceLink[],
  changes: readonly OrderChange[]
): readonly SpaceLink[] => {
  if (changes.length === 0) return links;
  const of = new Map(changes.map((change) => [`${change.parentId} ${change.roomId}`, change]));
  return links.map((link) => {
    const change = of.get(`${link.parentId} ${link.roomId}`);
    return change ? { ...link, order: change.order } : link;
  });
};

/** The page with these orders, everything where it stands. */
export const orderedGroups = (
  groups: readonly SpaceGroup[],
  changes: readonly OrderChange[]
): SpaceGroup[] =>
  groups.map((group) => ({
    ...group,
    ...(group.link && { link: withOrders([group.link], changes)[0] }),
    ...(group.rooms && { rooms: [...withOrders(group.rooms, changes)] }),
  }));

/**
 * The page after a move, and the orders it takes. `undefined` for a move that
 * leads nowhere or needs a change in a space where `may` says no.
 */
export const arranged = (
  groups: readonly SpaceGroup[],
  { roomId, from, to, group, before }: Move,
  may: (parentId: string) => boolean
): Arranged | undefined => {
  if (roomId === before) return undefined;
  if (group) {
    const [top, ...rest] = groups;
    const own = rest.find((one) => one.spaceId === roomId);
    if (!own?.link) return undefined;
    const others = rest.filter((one) => one !== own);
    const found = others.findIndex((one) => one.spaceId === before);
    if (before !== undefined && found < 0) return undefined;
    const at = found < 0 ? others.length : found;
    const next = [...others.slice(0, at), own, ...others.slice(at)];
    const links = next.map((one) => one.link).filter((link): link is SpaceLink => !!link);
    if (links.length !== next.length) return undefined;
    const changes = orderChanges(links, at, may);
    if (!changes) return undefined;
    const ordered = withOrders(links, changes);
    return {
      groups: [top, ...next.map((one, index) => ({ ...one, link: ordered[index] }))],
      changes,
    };
  }

  const source = groups.find((one) => one.spaceId === from)?.rooms;
  const target = groups.find((one) => one.spaceId === to)?.rooms;
  const own = source?.find((link) => link.roomId === roomId);
  if (!own || !target || !may(from) || !may(to)) return undefined;
  // A space that lists the room already keeps its own link to it.
  const link = target.find((one) => one.roomId === roomId) ?? { ...own, parentId: to };
  const others = target.filter((one) => one.roomId !== roomId);
  const found = others.findIndex((one) => one.roomId === before);
  if (before !== undefined && found < 0) return undefined;
  const at = found < 0 ? others.length : found;
  const next = [...others.slice(0, at), link, ...others.slice(at)];
  const changes = orderChanges(next, at, may);
  if (!changes) return undefined;
  // The space it goes into has to be told its order, whatever it was before.
  if (from !== to && !changes.some((change) => change.roomId === roomId)) {
    changes.push({ parentId: to, roomId, order: link.order });
  }
  const ordered = withOrders(next, changes);
  return {
    groups: groups.map((one) => {
      if (one.spaceId === to) return { ...one, rooms: [...ordered] };
      if (one.spaceId === from) {
        return { ...one, rooms: one.rooms?.filter((room) => room.roomId !== roomId) };
      }
      return one;
    }),
    changes,
  };
};

/** Whether the room or group stands where the move puts it already. */
export const isInPlace = (groups: readonly SpaceGroup[], move: Move): boolean => {
  if (move.from !== move.to) return false;
  const ids = move.group
    ? groups.slice(1).map((one) => one.spaceId)
    : groups.find((one) => one.spaceId === move.to)?.rooms?.map((link) => link.roomId) ?? [];
  const at = ids.indexOf(move.roomId);
  return at >= 0 && ids[at + 1] === move.before;
};

/**
 * One step up or down, as the arrows make it: past its neighbor, and at the
 * end of its group into the next one that may be changed. `undefined` at the
 * very end.
 */
export const stepMove = (
  groups: readonly SpaceGroup[],
  what: Pick<Move, 'roomId' | 'from' | 'group'>,
  down: boolean,
  { may, mayLeave }: { may: (spaceId: string) => boolean; mayLeave: boolean }
): Move | undefined => {
  const { roomId, from, group } = what;
  if (!may(from)) return undefined;
  const ids = group
    ? groups.slice(1).map((one) => one.spaceId)
    : groups.find((one) => one.spaceId === from)?.rooms?.map((link) => link.roomId) ?? [];
  const at = ids.indexOf(roomId);
  if (at < 0) return undefined;
  if (down ? at < ids.length - 1 : at > 0) {
    return { ...what, to: from, before: down ? ids[at + 2] : ids[at - 1] };
  }
  if (group || !mayLeave) return undefined;
  const here = groups.findIndex((one) => one.spaceId === from);
  const further = down ? groups.slice(here + 1) : groups.slice(0, here).reverse();
  const next = further.find((one) => one.rooms && may(one.spaceId));
  if (!next?.rooms) return undefined;
  const others = next.rooms.filter((link) => link.roomId !== roomId);
  return { ...what, to: next.spaceId, before: down ? others[0]?.roomId : undefined };
};

/** Whether the rooms the backend has now show what a finished move wrote. */
export const isShown = (
  groups: readonly SpaceGroup[],
  move: Move,
  changes: readonly OrderChange[]
): boolean => {
  const linkOf = (parentId: string, roomId: string) =>
    move.group
      ? groups.find((one) => one.spaceId === roomId)?.link
      : groups
          .find((one) => one.spaceId === parentId)
          ?.rooms?.find((link) => link.roomId === roomId);
  if (!linkOf(move.to, move.roomId)) return false;
  if (move.from !== move.to && linkOf(move.from, move.roomId)) return false;
  return changes.every((change) => {
    const link = linkOf(change.parentId, change.roomId);
    return !link || link.parentId !== change.parentId || link.order === change.order;
  });
};
