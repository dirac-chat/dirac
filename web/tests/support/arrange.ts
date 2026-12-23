// What the backend makes of `account.arrange`, folders of spaces included.
import type { ArrangeParams, JsonValue } from '../../src/backend/protocol.gen';

const LISTS = {
  spaces: { type: 'in.cinny.spaces', key: 'sidebar' },
  pinnedRooms: { type: 'chat.dirac.pinned_rooms', key: 'room_ids' },
};

type Folder = { id: string; content: string[] };
type Entry = string | Folder;

export const arrangedType = ({ list }: ArrangeParams): string => LISTS[list].type;

const idOf = (entry: Entry): string => (typeof entry === 'string' ? entry : entry.id);
const within = (entry: Entry): string[] => (typeof entry === 'string' ? [] : entry.content);
const spacesOf = (entry: Entry): string[] =>
  typeof entry === 'string' ? [entry] : [...entry.content];

/** The content with the move made. */
export const arrangedContent = (
  content: JsonValue | undefined,
  { list, item, to, loose }: ArrangeParams
): JsonValue => {
  const { key } = LISTS[list];
  const before = (content ?? {}) as Record<string, Entry[] | undefined>;
  const known = before[key] ?? [];
  const holds = (entry: Entry, id: string) => idOf(entry) === id || within(entry).includes(id);
  const entries: Entry[] = [
    ...known,
    // What goes off the list puts nothing on it.
    ...(to.t === 'out' ? [] : loose ?? []).filter((id) => !known.some((entry) => holds(entry, id))),
  ];
  const withEntries = (next: Entry[]) => ({ ...before, [key]: next } as JsonValue);
  if (to.t === 'on' && entries.some((entry) => holds(entry, item))) return withEntries(entries);

  // Out of where it is, with everything in it if it is a folder.
  const taken = entries.find((entry) => idOf(entry) === item) ?? item;
  const rest = entries
    .filter((entry) => entry !== taken)
    .map((entry) =>
      typeof entry === 'string'
        ? entry
        : { ...entry, content: entry.content.filter((id) => id !== item) }
    )
    .filter((entry) => typeof entry === 'string' || entry.content.length > 0);
  if (to.t === 'out') return withEntries(rest);
  if (to.t === 'on') return withEntries([...rest, taken]);

  if (to.t === 'into' || to.t === 'together') {
    const folder = rest.find((entry) => typeof entry !== 'string' && entry.id === to.folder);
    if (folder && typeof folder !== 'string') folder.content.push(...spacesOf(taken));
    if (folder || to.t === 'into') return withEntries(folder ? rest : [...rest, taken]);
  }
  const place = rest.findIndex((entry) => holds(entry, to.other));
  const other = rest[place];
  if (other === undefined) return withEntries([...rest, taken]);
  const after = to.t === 'before' ? 0 : 1;
  if (typeof other !== 'string' && other.id !== to.other) {
    other.content.splice(other.content.indexOf(to.other) + after, 0, ...spacesOf(taken));
  } else if (to.t === 'together') {
    rest[place] = { id: to.folder, content: [to.other, ...spacesOf(taken)] };
  } else rest.splice(place + after, 0, taken);
  return withEntries(rest);
};
