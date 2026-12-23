// What the backend makes of `account.arrange`, but for moves into a folder.
import type { ArrangeParams, JsonValue } from '../../src/backend/protocol.gen';

const LISTS = {
  spaces: { type: 'in.cinny.spaces', key: 'sidebar' },
  pinnedRooms: { type: 'chat.dirac.pinned_rooms', key: 'room_ids' },
};

export const arrangedType = ({ list }: ArrangeParams): string => LISTS[list].type;

type Folder = { content: string[] };
type Entry = string | Folder;
const holds = (entry: Entry, item: string): boolean =>
  typeof entry === 'string' ? entry === item : entry.content.includes(item);

/** The entries without the item, and without a folder that this empties. */
const without = (entries: Entry[], item: string): Entry[] =>
  entries.flatMap((entry) => {
    if (!holds(entry, item)) return [entry];
    if (typeof entry === 'string') return [];
    const content = entry.content.filter((id) => id !== item);
    return content.length > 0 ? [{ ...entry, content }] : [];
  });

/** The content with the move made; a move into a folder is not played. */
export const arrangedContent = (
  content: JsonValue | undefined,
  { list, item, to, loose }: ArrangeParams
): JsonValue => {
  const { key } = LISTS[list];
  const before = (content ?? {}) as Record<string, Entry[] | undefined>;
  const known = before[key] ?? [];
  const missing = (loose ?? []).filter((id) => !known.some((entry) => holds(entry, id)));
  const entries = to.t === 'out' ? known : [...known, ...missing];
  if (to.t === 'on' && entries.some((entry) => holds(entry, item))) {
    return { ...before, [key]: entries } as JsonValue;
  }
  const rest = without(entries, item);
  if (to.t === 'on') rest.push(item);
  else if (to.t === 'before') rest.splice(rest.indexOf(to.other), 0, item);
  else if (to.t === 'after') rest.splice(rest.indexOf(to.other) + 1, 0, item);
  else if (to.t !== 'out') throw new Error(`the mock does not play ${to.t}`);
  return { ...before, [key]: rest } as JsonValue;
};
