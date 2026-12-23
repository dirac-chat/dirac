import { rateLimitedActions } from '../../utils/matrix';
import { ChildContent, isListed } from '../space-rooms/spaceChildren';

export type AddChildrenIO = {
  /** The space's child event for a room, as the homeserver has it now. */
  readChild(roomId: string): Promise<ChildContent | undefined>;
  via(roomId: string): Promise<string[]>;
  writeChild(roomId: string, content: ChildContent): Promise<unknown>;
};

/**
 * Lists rooms in a space. Each room's child event is read from the
 * homeserver right before it is written, and on every retry: a room someone
 * listed after it was picked keeps the event they wrote. A room that has no
 * server to join it through is not listed with an empty one. Returns the
 * rooms that could not be added, with why.
 */
export const addChildren = async <T extends { roomId: string }>(
  io: AddChildrenIO,
  rooms: T[],
  ownServer: string | undefined
): Promise<Array<{ room: T; error: unknown }>> => {
  const failures = await rateLimitedActions(rooms, async (room) => {
    const found = await io.via(room.roomId).catch(() => [] as string[]);
    const via = found.length > 0 ? found : [ownServer].filter((s): s is string => !!s);
    if (via.length === 0) throw new Error('no server to join it through was found');
    const stored = await io.readChild(room.roomId);
    if (isListed(stored)) return;
    await io.writeChild(room.roomId, { auto_join: false, suggested: false, via });
  });
  return failures.map((failure) => ({ room: failure.item, error: failure.error }));
};
