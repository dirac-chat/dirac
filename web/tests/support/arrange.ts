// What the backend makes of `account.arrange`, for lists without folders.
import type { ArrangeParams, JsonValue } from '../../src/backend/protocol.gen';

const LISTS = {
  spaces: { type: 'in.cinny.spaces', key: 'sidebar' },
  pinnedRooms: { type: 'chat.dirac.pinned_rooms', key: 'room_ids' },
};

export const arrangedType = ({ list }: ArrangeParams): string => LISTS[list].type;

/** The content with the move made; a move into a folder is not played. */
export const arrangedContent = (
  content: JsonValue | undefined,
  { list, item, to, loose }: ArrangeParams
): JsonValue => {
  const { key } = LISTS[list];
  const before = (content ?? {}) as Record<string, string[] | undefined>;
  const known = before[key] ?? [];
  const entries = [...known, ...(loose ?? []).filter((id) => !known.includes(id))];
  if (to.t === 'on' && entries.includes(item)) return { ...before, [key]: entries } as JsonValue;
  const rest = entries.filter((id) => id !== item);
  if (to.t === 'on') rest.push(item);
  else if (to.t === 'before') rest.splice(rest.indexOf(to.other), 0, item);
  else if (to.t === 'after') rest.splice(rest.indexOf(to.other) + 1, 0, item);
  else if (to.t !== 'out') throw new Error(`the mock does not play ${to.t}`);
  return { ...before, [key]: rest } as JsonValue;
};
