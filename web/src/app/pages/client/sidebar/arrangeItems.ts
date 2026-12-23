import type { ArrangedPlace } from '../../../../backend/protocol.gen';
import { ISidebarFolder, SidebarItems, sidebarItemWithout } from '../../../hooks/useSidebarItems';
import type { TouchDropKind } from './touchDropKind';

type Item = SidebarItems[number];

const idOf = (item: Item): string => (typeof item === 'string' ? item : item.id);
const spacesOf = (item: Item): string[] => (typeof item === 'string' ? [item] : item.content);

const folderWith = (items: SidebarItems, spaceId: string): ISidebarFolder | undefined =>
  items.find(
    (item): item is ISidebarFolder => typeof item !== 'string' && item.content.includes(spaceId)
  );

/** What stands in one line with an item: the spaces of its folder, or the whole rail. */
const lineOf = (items: SidebarItems, id: string): string[] =>
  folderWith(items, id)?.content ?? items.map(idOf);

/**
 * The items with one of them put elsewhere, as the backend does it to the
 * account's arrangement. A move that is made already changes nothing, nor does
 * one that names what is not there.
 */
export const arranged = (items: SidebarItems, id: string, to: ArrangedPlace): SidebarItems => {
  const taken = items.find((item) => idOf(item) === id) ?? (folderWith(items, id) && id);
  if (taken === undefined || to.t === 'on') return items;
  const rest = sidebarItemWithout(items, id);
  if (to.t === 'out') return rest;

  if (to.t === 'into' || to.t === 'together') {
    if (folderWith(items, id)?.id === to.folder) return items;
    const joins = [to.folder, to.t === 'together' && to.other].find((one) =>
      rest.some((item) => idOf(item) === one)
    );
    if (!joins) return items;
    return rest.map((item): Item => {
      if (idOf(item) !== joins) return item;
      const content = [...spacesOf(item), ...spacesOf(taken)];
      return typeof item === 'string' ? { id: to.folder, content } : { ...item, content };
    });
  }

  /** `line` with `more` beside the other one. */
  const beside = <T>(line: T[], isOther: (one: T) => boolean, more: T[]): T[] =>
    line.flatMap((one) => {
      if (!isOther(one)) return [one];
      return to.t === 'before' ? [...more, one] : [one, ...more];
    });
  const folder = folderWith(rest, to.other);
  if (folder) {
    const content = beside(folder.content, (spaceId) => spaceId === to.other, spacesOf(taken));
    return rest.map((item) => (item === folder ? { ...folder, content } : item));
  }
  if (!rest.some((item) => idOf(item) === to.other)) return items;
  return beside(rest, (item) => idOf(item) === to.other, [taken]);
};

export const sameItems = (a: SidebarItems, b: SidebarItems): boolean =>
  JSON.stringify(a) === JSON.stringify(b);

/**
 * What dropping `source` on `target` can do. A space goes above or below
 * another, or makes a folder with it; a closed folder takes a space or another
 * folder in; in an open one only the place among its spaces is chosen.
 */
export const dropKinds = (
  items: SidebarItems,
  opened: ReadonlySet<string>,
  target: string,
  source: string
): TouchDropKind[] => {
  if (target === source) return [];
  const sides: TouchDropKind[] = ['reorder-above', 'reorder-below'];
  const isFolder = (id: string) => items.some((item) => typeof item !== 'string' && item.id === id);
  if (folderWith(items, target) || opened.has(target)) return sides;
  if (isFolder(source) && !isFolder(target)) return sides;
  return [...sides, 'make-child'];
};

/**
 * Where the line is drawn for a drop: between two items it is above the second,
 * and below the button of an open folder it is above the first space in it.
 */
export const dropLine = (
  items: SidebarItems,
  opened: ReadonlySet<string>,
  target: string,
  kind: TouchDropKind
): { target: string; kind: TouchDropKind } => {
  if (kind !== 'reorder-below') return { target, kind };
  const inFolder =
    opened.has(target) && items.find((item) => typeof item !== 'string' && item.id === target);
  if (inFolder) return { target: spacesOf(inFolder)[0], kind: 'reorder-above' };
  const line = lineOf(items, target);
  const next = line[line.indexOf(target) + 1];
  return next === undefined ? { target, kind } : { target: next, kind: 'reorder-above' };
};

/** The place a drop asks for. Two spaces come together in the folder `newFolder`. */
export const droppedAt = (
  items: SidebarItems,
  target: string,
  kind: TouchDropKind,
  newFolder: string
): ArrangedPlace => {
  if (kind === 'reorder-above') return { t: 'before', other: target };
  if (kind === 'reorder-below') return { t: 'after', other: target };
  return items.includes(target)
    ? { t: 'together', other: target, folder: newFolder }
    : { t: 'into', folder: target };
};

/** The place one step up or down its line; nothing at the end of it. */
export const stepped = (
  items: SidebarItems,
  id: string,
  direction: 'up' | 'down'
): ArrangedPlace | undefined => {
  const line = lineOf(items, id);
  const at = line.indexOf(id);
  const other = at < 0 ? undefined : line[direction === 'up' ? at - 1 : at + 1];
  if (other === undefined) return undefined;
  return { t: direction === 'up' ? 'before' : 'after', other };
};
