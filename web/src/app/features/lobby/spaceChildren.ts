import { useCallback } from 'react';
import { useCommand } from '../../../backend/hooks';
import { JsonValue } from '../../../backend/protocol.gen';
import { StateEvent } from '../../../types/matrix/room';

type ChildContent = Record<string, unknown>;

/**
 * Writes a space's `m.space.child` events. A change keeps whatever else the
 * stored event says (`auto_join` and the like), which the `spaces` stream
 * does not carry.
 */
export const useSpaceChildState = () => {
  const command = useCommand();

  /** The full content of every child event of a space, by child room ID. */
  const childContents = useCallback(
    async (parentId: string): Promise<Map<string, ChildContent>> => {
      const events = (await command('room.getState', {
        roomId: parentId,
        type: StateEvent.SpaceChild,
      }).catch(() => [])) as Array<{ state_key?: string; content?: ChildContent }>;
      const contents = new Map<string, ChildContent>();
      events.forEach((event) => {
        if (typeof event?.state_key === 'string' && event.content) {
          contents.set(event.state_key, event.content);
        }
      });
      return contents;
    },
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

  /** Changes some fields of a child's event, keeping the rest of it. */
  const updateChild = useCallback(
    async (parentId: string, childId: string, fallback: ChildContent, change: ChildContent) => {
      const stored = (await childContents(parentId)).get(childId);
      return setChild(parentId, childId, { ...(stored ?? fallback), ...change });
    },
    [childContents, setChild]
  );

  return { childContents, setChild, updateChild };
};
