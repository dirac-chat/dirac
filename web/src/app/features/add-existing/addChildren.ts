import { rateLimitedActions } from '../../utils/matrix';
import { ChildContent, isListed } from '../lobby/spaceChildren';

export type AddChildrenIO = {
  /** Every child event of the space, whole, read now. */
  readChildren(): Promise<Map<string, ChildContent>>;
  via(roomId: string): Promise<string[]>;
  writeChild(roomId: string, content: ChildContent): Promise<unknown>;
};

/**
 * Lists rooms in a space. The space's children are read when the change is
 * applied, not when the rooms were picked: one someone listed in between
 * keeps the event they wrote. Returns the rooms that could not be added.
 */
export const addChildren = async <T extends { roomId: string }>(
  io: AddChildrenIO,
  rooms: T[]
): Promise<T[]> => {
  const children = await io.readChildren();
  const failures = await rateLimitedActions(
    rooms.filter((room) => !isListed(children.get(room.roomId))),
    async (room) => {
      const via = await io.via(room.roomId);
      await io.writeChild(room.roomId, { auto_join: false, suggested: false, via });
    }
  );
  return failures.map((failure) => failure.item);
};
