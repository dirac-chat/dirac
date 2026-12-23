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

/** An open folder is dropped beside at its edges, each a place of its own. */
export type Side = 'above' | 'below';
export const edgeOf = (folderId: string, side: Side): string => `${side} ${folderId}`;
const folderAtEdge = (target: string): string | undefined =>
  /^(above|below) /.test(target) ? target.slice('above '.length) : undefined;

/**
 * What dropping `source` on `target` can do. A space goes above or below
 * another, or makes a folder with it; a closed folder does all of this with
 * its spaces; and in an open one only the place among its spaces is chosen.
 */
export const dropKinds = (items: SidebarItems, target: string, source: string): TouchDropKind[] => {
  if (target === source) return [];
  if (folderAtEdge(target) !== undefined) {
    return [target.startsWith('above') ? 'reorder-above' : 'reorder-below'];
  }
  const sides: TouchDropKind[] = ['reorder-above', 'reorder-below'];
  return folderWith(items, target) ? sides : [...sides, 'make-child'];
};

/** The place a drop asks for. A space and what is dropped on it come together in `newFolder`. */
export const droppedAt = (
  items: SidebarItems,
  target: string,
  kind: TouchDropKind,
  newFolder: string
): ArrangedPlace => {
  const other = folderAtEdge(target) ?? target;
  if (kind === 'reorder-above') return { t: 'before', other };
  if (kind === 'reorder-below') return { t: 'after', other };
  return items.includes(other)
    ? { t: 'together', other, folder: newFolder }
    : { t: 'into', folder: other };
};

/**
 * The place one step up or down, past the next tile that can be moved: into an
 * open folder, among its spaces and out of it again. Nothing at either end.
 */
export const stepped = (
  items: SidebarItems,
  opened: ReadonlySet<string>,
  id: string,
  direction: 'up' | 'down'
): ArrangedPlace | undefined => {
  const tiles = items.flatMap((item) => (opened.has(idOf(item)) ? spacesOf(item) : [idOf(item)]));
  const at = tiles.indexOf(id);
  const other = at < 0 ? undefined : tiles[direction === 'up' ? at - 1 : at + 1];
  if (other === undefined) return undefined;
  return { t: direction === 'up' ? 'before' : 'after', other };
};
