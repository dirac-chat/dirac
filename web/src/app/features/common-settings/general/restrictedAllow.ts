import { StateEvent } from '../../../../types/matrix/room';
import { RoomPermissionsAPI } from '../../../hooks/useRoomPermissions';
import { ChildContent, isListed } from '../../lobby/spaceChildren';

type StateEvents = Array<{ state_key?: unknown; content?: unknown }>;

/**
 * The spaces whose members may join a room under a restricted rule, worked
 * out when the rule is saved: the spaces the room names as its parents, as
 * they are now, that list the room too. A room that names none takes the
 * space the settings were opened in, and the spaces below it, that list it.
 * A parent event without servers to join through, cleared or redacted, names
 * nothing. A rule that would let no space in is refused, not saved.
 */
export const restrictedAllow = async (
  readParents: () => Promise<unknown>,
  roomParents: ReadonlySet<string> | undefined,
  spaceId: string | undefined,
  subspaces: readonly string[]
): Promise<string[]> => {
  const events = (await readParents()) as StateEvents;
  const parents = events
    .filter((event) => isListed(event?.content as ChildContent | undefined))
    .map((event) => event?.state_key)
    .filter((parentId): parentId is string => typeof parentId === 'string')
    .filter((parentId) => roomParents?.has(parentId));
  if (parents.length === 0 && spaceId && roomParents) {
    subspaces
      .filter((subspaceId) => roomParents.has(subspaceId))
      .forEach((subspaceId) => parents.push(subspaceId));
    if (roomParents.has(spaceId)) parents.push(spaceId);
  }
  if (parents.length === 0) {
    throw new Error(
      'This room is in no space whose members it could let in, so its access was left as it was.'
    );
  }
  return parents;
};

/** Whether someone may change who can join a room. */
export const canChangeJoinRule = (permissions: RoomPermissionsAPI, userId: string): boolean =>
  permissions.stateEvent(StateEvent.RoomJoinRules, userId);
