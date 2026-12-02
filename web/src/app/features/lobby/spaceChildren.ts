import { useCallback } from 'react';
import { useCommand } from '../../../backend/hooks';
import { JsonValue } from '../../../backend/protocol.gen';
import { StateEvent } from '../../../types/matrix/room';

export type ChildContent = Record<string, unknown>;

type StateEvents = Array<{ state_key?: unknown; content?: unknown }>;

/**
 * The full content of every child event of a space, by child room ID, from
 * a read of its state. A read that fails fails the action that needed it:
 * what the `spaces` stream carries is not the whole event, and writing from
 * it would drop the rest.
 */
export const readChildContents = async (
  readState: () => Promise<unknown>,
  spaceName: string
): Promise<Map<string, ChildContent>> => {
  let events: StateEvents;
  try {
    events = (await readState()) as StateEvents;
  } catch (error) {
    throw new Error(
      `What ${spaceName} lists could not be read, so nothing was changed. (${
        error instanceof Error ? error.message : String(error)
      })`
    );
  }
  const contents = new Map<string, ChildContent>();
  events.forEach((event) => {
    if (
      typeof event?.state_key === 'string' &&
      event.content &&
      typeof event.content === 'object'
    ) {
      contents.set(event.state_key, event.content as ChildContent);
    }
  });
  return contents;
};

/** Whether a child event still lists its room: one without servers to join through does not. */
export const isListed = (content: ChildContent | undefined): content is ChildContent =>
  Array.isArray(content?.via) &&
  content.via.some((server) => typeof server === 'string' && server.length > 0);

/**
 * Writes a space's `m.space.child` events. A change keeps whatever else the
 * stored event says (`auto_join` and the like), which the `spaces` stream
 * does not carry.
 */
export const useSpaceChildState = () => {
  const command = useCommand();

  /** The full content of every child event of a space, by child room ID. */
  const childContents = useCallback(
    (parentId: string, spaceName = 'the space'): Promise<Map<string, ChildContent>> =>
      readChildContents(
        () => command('room.getState', { roomId: parentId, type: StateEvent.SpaceChild }),
        spaceName
      ),
    [command]
  );

  const setChild = useCallback(
    (parentId: string, childId: string, content: ChildContent) =>
      command('room.setState', {
        roomId: parentId,
        type: StateEvent.SpaceChild,
        stateKey: childId,
        content: content as JsonValue,
      }),
    [command]
  );

  /**
   * Changes some fields of a child's event, keeping the rest of it. A child
   * the space no longer lists stays out.
   */
  const updateChild = useCallback(
    async (parentId: string, childId: string, change: ChildContent) => {
      const stored = (await childContents(parentId)).get(childId);
      if (!stored || !isListed(stored)) {
        throw new Error('The space no longer lists it, so nothing was changed.');
      }
      return setChild(parentId, childId, { ...stored, ...change });
    },
    [childContents, setChild]
  );

  return { childContents, setChild, updateChild };
};
