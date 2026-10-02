/** What a space says about one of its children. */
type HierarchyChild = {
  state_key: string;
  origin_server_ts?: number;
  content?: { via?: string[]; order?: string };
};

/** One room of a space's hierarchy, as the homeserver describes it. */
export type HierarchyRoom = {
  room_id: string;
  name?: string;
  topic?: string;
  avatar_url?: string;
  canonical_alias?: string;
  num_joined_members?: number;
  room_type?: string;
  children_state?: HierarchyChild[];
};

export type LobbyRoom = {
  room: HierarchyRoom;
  /** The servers the space names for reaching the room. */
  via: string[];
};

/** A space of the hierarchy with what it lists. */
export type LobbySection = {
  spaceId: string;
  name: string;
  children: LobbyRoom[];
};

const SPACE = 'm.space';

/**
 * The order a space gives its children: by the `order` each has, those
 * without one after the others by the time they were added, as the
 * specification has it.
 */
const byOrder = (a: HierarchyChild, b: HierarchyChild): number => {
  const orderA = a.content?.order;
  const orderB = b.content?.order;
  if (orderA !== undefined && orderB !== undefined && orderA !== orderB) {
    return orderA < orderB ? -1 : 1;
  }
  if (orderA !== undefined && orderB === undefined) return -1;
  if (orderA === undefined && orderB !== undefined) return 1;
  const added = (a.origin_server_ts ?? 0) - (b.origin_server_ts ?? 0);
  if (added !== 0) return added;
  return a.state_key < b.state_key ? -1 : 1;
};

/**
 * Lays a hierarchy out as sections: the space first, then every space below
 * it, each with the rooms and spaces it lists. A child the homeserver did
 * not describe (it cannot be seen, or was removed) is left out, and so is a
 * child whose listing was taken back (no `via`).
 */
export const lobbySections = (spaceId: string, rooms: HierarchyRoom[]): LobbySection[] => {
  const byId = new Map(rooms.map((room) => [room.room_id, room]));
  const sections: LobbySection[] = [];
  const seen = new Set<string>();

  const visit = (id: string) => {
    const space = byId.get(id);
    if (!space || seen.has(id)) return;
    seen.add(id);
    const children: LobbyRoom[] = [];
    [...(space.children_state ?? [])].sort(byOrder).forEach((child) => {
      const via = child.content?.via;
      const room = byId.get(child.state_key);
      if (!room || !Array.isArray(via) || via.length === 0) return;
      children.push({ room, via });
    });
    sections.push({ spaceId: id, name: space.name ?? space.canonical_alias ?? id, children });
    children.forEach(({ room }) => {
      if (room.room_type === SPACE) visit(room.room_id);
    });
  };

  visit(spaceId);
  return sections;
};
