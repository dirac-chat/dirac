import { useMemo } from 'react';
import { useCommand } from '../../../backend/hooks';
import { JsonValue } from '../../../backend/protocol.gen';
import { StateEvent } from '../../../types/matrix/room';
import { homeserverStateReader } from '../../utils/homeserverState';
import { isServerName } from '../../utils/serverName';

export type ChildContent = Record<string, unknown>;

/** Reads and writes a space's `m.space.child` events at the homeserver. */
export type ChildIO = {
  /** The event as the homeserver has it now; `undefined` when there is none. */
  read(spaceId: string, childId: string): Promise<ChildContent | undefined>;
  write(spaceId: string, childId: string, content: ChildContent): Promise<unknown>;
};

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Whether a child or parent event links its room: one without a valid
 * server to join through, cleared or redacted, does not.
 */
export const isListed = (content: ChildContent | undefined): content is ChildContent =>
  Array.isArray(content?.via) && content.via.some(isServerName);

/**
 * A child event as the homeserver has it, read right before the write that
 * starts from it. A read that fails stops that write.
 */
export const readChild = async (
  io: ChildIO,
  spaceId: string,
  childId: string,
  spaceName = 'the space'
): Promise<ChildContent | undefined> => {
  try {
    return await io.read(spaceId, childId);
  } catch (error) {
    throw new Error(
      `What ${spaceName} says about it could not be read, so nothing was changed. (${reason(
        error
      )})`
    );
  }
};

/**
 * Changes some fields of a child event and keeps the rest of it, as the
 * homeserver has it now. A link removed meanwhile stays removed.
 */
export const changeChild = async (
  io: ChildIO,
  spaceId: string,
  childId: string,
  change: ChildContent
): Promise<void> => {
  const stored = await readChild(io, spaceId, childId);
  if (!isListed(stored)) {
    throw new Error('The space no longer lists it, so nothing was changed.');
  }
  await io.write(spaceId, childId, { ...stored, ...change });
};

/** Takes a room out of a space, unless someone already did. */
export const removeChild = async (io: ChildIO, spaceId: string, childId: string): Promise<void> => {
  const stored = await readChild(io, spaceId, childId);
  if (!isListed(stored)) return;
  await io.write(spaceId, childId, {});
};

/** A space's child events, read and written at the homeserver. */
export const useSpaceChildState = () => {
  const command = useCommand();
  return useMemo(() => {
    const readState = homeserverStateReader(command);
    const io: ChildIO = {
      read: (spaceId, childId) => readState(spaceId, StateEvent.SpaceChild, childId),
      write: (spaceId, childId, content) =>
        command('room.setState', {
          roomId: spaceId,
          type: StateEvent.SpaceChild,
          stateKey: childId,
          content: content as JsonValue,
        }),
    };
    return {
      io,
      updateChild: (spaceId: string, childId: string, change: ChildContent) =>
        changeChild(io, spaceId, childId, change),
      removeChild: (spaceId: string, childId: string) => removeChild(io, spaceId, childId),
    };
  }, [command]);
};
