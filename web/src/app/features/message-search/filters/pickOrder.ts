// What the search's boxes list, and in which order. No React and no backend.
import type { Suggestions } from '../../../../backend/protocol.gen';
import { isUserId } from '../../../utils/matrix';

/** Someone a box offers. */
export type Person = {
  userId: string;
  name: string;
  avatarUrl?: string;
  /** Said at the end of their row: "You", "Left", "Blocked". */
  says?: string;
};
export type Group<T> = { heading?: string; items: T[] };

const plain = (text: string) => text.normalize('NFKC').toLocaleLowerCase();

/**
 * Those that have the words in one of their texts: where a text begins with
 * them first, otherwise in the order given.
 */
export const matching = <T>(
  items: readonly T[],
  asked: string,
  texts: (item: T) => (string | undefined)[]
): T[] => {
  const words = plain(asked.trim()).replace(/^[@#]/, '');
  if (!words) return [...items];
  const starts: T[] = [];
  const holds: T[] = [];
  items.forEach((item) => {
    const has = texts(item).map((text) => plain(text ?? '').replace(/^[@#]/, ''));
    if (has.some((text) => text.startsWith(words))) starts.push(item);
    else if (has.some((text) => text.includes(words))) holds.push(item);
  });
  return [...starts, ...holds];
};

/**
 * The order of a list that is on screen: what was shown keeps its place, and
 * what is new goes to the end. Nothing moves under the pointer.
 */
export const keepOrder = (shown: readonly string[], now: readonly string[]): string[] => {
  const here = new Set(now);
  const before = new Set(shown);
  return [...shown.filter((key) => here.has(key)), ...now.filter((key) => !before.has(key))];
};

/** A part of an answer with what was known before it, which it adds to. */
export const added = (part: Suggestions, known?: Suggestions): Suggestions => {
  const items = [...new Set([...part.items, ...(known?.items ?? [])])];
  const byId = new Map(
    [...(known?.people ?? []), ...(part.people ?? [])].map((one) => [one.userId, one])
  );
  const people = part.people && items.map((userId) => byId.get(userId) ?? { userId });
  return { ...part, items, people };
};

/**
 * A whole address typed by hand can be chosen, whoever or whatever it is. It
 * stands on top, but below the found ones while it may be the beginning of one.
 */
const withAddress = <T>(typed: T, address: string, items: T[], text: (item: T) => string) => {
  const own: Group<T> = { heading: 'This address', items: [typed] };
  const begins = items.some((item) => plain(text(item)).startsWith(plain(address)));
  return begins ? [{ items }, own] : [own, { items }];
};

/** Some of a list's people, by ID: active lately, or the others of the room. */
export type Run = { lately: boolean; ids: string[] };

/**
 * The people of an open list once more is known: who was active first, then
 * the rest of the room. The rows in sight stay as they are, and what is new
 * goes below them; `inSight` is those and the ones above them.
 */
export const runsWith = (
  before: readonly Run[],
  lately: readonly string[],
  room: readonly string[],
  inSight: readonly string[]
): Run[] => {
  const here = new Set(room);
  const shown = before.map((run) => ({
    ...run,
    ids: run.lately ? run.ids : run.ids.filter((id) => here.has(id)),
  }));
  const sight = new Set(inSight);
  // How many of them, from the top, stay.
  const kept = shown
    .flatMap((run) => run.ids)
    .reduce((last, id, index) => (sight.has(id) ? index + 1 : last), 0);
  const runs: Run[] = [];
  const below: Record<'lately' | 'room', string[]> = { lately: [], room: [] };
  let at = 0;
  shown.forEach((run) => {
    const stay = run.ids.slice(0, Math.max(0, kept - at));
    if (stay.length > 0) runs.push({ ...run, ids: stay });
    below[run.lately ? 'lately' : 'room'].push(...run.ids.slice(stay.length));
    at += run.ids.length;
  });
  const placed = new Set(runs.flatMap((run) => run.ids));
  const add = (isLately: boolean, ids: readonly string[]) => {
    const more = ids.filter((id) => !placed.has(id) && placed.add(id));
    const last = runs[runs.length - 1];
    if (last?.lately === isLately) last.ids = [...last.ids, ...more];
    else if (more.length > 0) runs.push({ lately: isLately, ids: more });
  };
  add(true, [...below.lately, ...lately]);
  add(false, keepOrder(below.room, room));
  return runs;
};

/**
 * The people a box offers. Nothing typed: those chosen, oneself (where that
 * is of use), then the others as they are ordered (`runsWith`).
 * Typed: one list of all who match, those active lately before the others.
 */
export const peopleGroups = ({
  asked,
  top = [],
  you,
  runs,
  roomName,
  named = false,
  more = [],
}: {
  asked: string;
  /** Chosen when the box opened, or found by typing since. */
  top?: readonly Person[];
  you?: Person;
  runs: readonly { lately: boolean; people: readonly Person[] }[];
  roomName?: string;
  /** The room's people have their heading also with nobody above them. */
  named?: boolean;
  /** Whom the backend found for the typed words besides. */
  more?: readonly Person[];
}): Group<Person>[] => {
  const seen = new Set<string>();
  const once = (people: readonly Person[]) =>
    people.filter((one) => !seen.has(one.userId) && seen.add(one.userId));
  const first = once(you ? [...top, you] : top);
  const words = asked.trim();
  const groups: Group<Person>[] = [{ items: first }];
  if (!words) {
    const met = { lately: false, room: false };
    runs.forEach(({ lately, people }) => {
      const items = once(people);
      if (items.length === 0) return;
      let heading: string | undefined;
      if (lately) heading = met.lately ? 'Also active recently' : 'Recently active';
      else if (roomName && (met.lately || met.room)) heading = `Also in ${roomName}`;
      // Alone, the people of the room need no heading.
      else if (roomName && named) heading = `In ${roomName}`;
      met[lately ? 'lately' : 'room'] = true;
      groups.push({ heading, items });
    });
  } else {
    const of = (isLately: boolean) =>
      once(runs.filter(({ lately }) => lately === isLately).flatMap(({ people }) => people));
    const found = matching([...first, ...of(true), ...of(false)], words, (one) => [
      one.name,
      one.userId,
    ]);
    const items = [...found, ...once(more)];
    const typed = { userId: words, name: words.slice(1).split(':')[0] };
    groups.pop();
    if (isUserId(words) && !items.some((one) => one.userId === words)) {
      groups.push(...withAddress<Person>(typed, words, items, (one) => one.userId));
    } else groups.push({ items });
  }
  return groups.filter((group) => group.items.length > 0);
};

const SITE = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/u;

/** The sites a box offers: those chosen, the most linked, and one typed whole. */
export const siteGroups = (
  asked: string,
  sites: readonly string[],
  top: readonly string[] = []
): Group<string>[] => {
  const words = asked.trim().toLowerCase();
  const items = matching([...new Set([...top, ...sites])], words, (site) => [site]);
  const groups =
    SITE.test(words) && !items.includes(words)
      ? withAddress(words, words, items, (site) => site)
      : [{ items }];
  return groups.filter((group) => group.items.length > 0);
};

/** Puts one into a choice, or takes it out; an empty choice is none. */
export const toggled = (chosen: readonly string[] | undefined, key: string) => {
  const next = chosen?.includes(key)
    ? chosen.filter((one) => one !== key)
    : [...(chosen ?? []), key];
  return next.length > 0 ? next : undefined;
};

/**
 * A choice after one was picked in a box, and those on top of its list: a row
 * that is in sight stays where it is, and one found by typing joins the top.
 */
export type Choice = { chosen: string[]; top: string[] };
export const chosenFrom = (chosen: readonly string[] = []): Choice => ({
  chosen: [...chosen],
  top: [...chosen],
});
export const pickIn = ({ chosen, top }: Choice, key: string, typed: boolean): Choice => ({
  chosen: toggled(chosen, key) ?? [],
  top: typed && !top.includes(key) ? [...top, key] : top,
});

/** What a box needs, in pixels, to be of use before it goes to the other side. */
const TALL = 460;
const EDGE = 12;
const GAP = 6;
const WIDE = 320;

export type Place = {
  anchor: { x: number; y: number; width: number; height: number };
  position: 'Left' | 'Bottom' | 'Top';
  maxHeight: number;
};
type Rect = { top: number; left: number; width: number; height: number };

/**
 * Where a box stands. Opened from a row of a menu, beside the menu, so that
 * all of it stays in sight, level with the row where the window is high
 * enough. Opened from a chip, below it, or above where there is more room.
 */
export const placeOf = (
  from: Rect,
  {
    innerWidth: windowWidth,
    innerHeight: windowHeight,
  }: { innerWidth: number; innerHeight: number },
  menu?: Rect
): Place => {
  if (menu) {
    const y = Math.max(menu.top, Math.min(from.top, windowHeight - EDGE - TALL));
    return {
      anchor: { x: menu.left, y, width: menu.width, height: from.height },
      position: 'Left',
      maxHeight: Math.min(TALL, windowHeight - EDGE - y),
    };
  }
  const below = windowHeight - (from.top + from.height) - GAP - EDGE;
  const above = from.top - GAP - EDGE;
  const down = below >= 320 || below >= above;
  return {
    anchor: {
      // Never past the window's edge.
      x: Math.max(EDGE, Math.min(from.left, windowWidth - EDGE - WIDE)),
      y: from.top,
      width: from.width,
      height: from.height,
    },
    position: down ? 'Bottom' : 'Top',
    maxHeight: Math.min(TALL, down ? below : above),
  };
};
