import { StateEvent } from '../../../../types/matrix/room';
import { RoomPermissionsAPI } from '../../../hooks/useRoomPermissions';
import { ChildContent, isListed } from '../../space-rooms/spaceChildren';

type AllowEntry = { type?: unknown; room_id?: unknown; [key: string]: unknown };

export type JoinRulesContent = {
  join_rule?: string;
  allow?: AllowEntry[];
  [key: string]: unknown;
};

/**
 * What saving a room's access reads, all from the homeserver at the time of
 * the save. A read that fails rejects, and nothing is saved.
 */
export type AccessIO = {
  /** The room's `m.space.parent` events, whole. */
  readParents(): Promise<Array<{ state_key?: unknown; content?: unknown }>>;
  /**
   * A space's child event for the room: `undefined` when there is none, and
   * `null` when the account may not see the space's state (it is not in it).
   */
  readChild(spaceId: string): Promise<ChildContent | undefined | null>;
  /** A space's child event for one of its subspaces, read as `readChild` reads. */
  readLink(spaceId: string, childId: string): Promise<ChildContent | undefined | null>;
  /**
   * The rooms the account is in now. The homeserver answers for a room the
   * account left with its state from when it left, so only these are read.
   */
  readJoined(): Promise<ReadonlySet<string>>;
  /** The room's join rule as it is now; `undefined` when it has none. */
  readJoinRules(): Promise<JoinRulesContent | undefined>;
};

const MEMBERSHIP = 'm.room_membership';
export const followsSpaces = (joinRule: unknown): boolean =>
  joinRule === 'restricted' || joinRule === 'knock_restricted';

/** The spaces below the open one, each with the parents it was last seen under. */
export type Subspaces = ReadonlyMap<string, readonly string[]>;

/**
 * The open space and the subspaces still below it: each subspace counts
 * only when a space already reached links to it now, read from the
 * homeserver, not because the synced tree still shows it there.
 */
const reachedSpaces = async (
  io: AccessIO,
  spaceId: string,
  subspaces: Subspaces,
  joined: ReadonlySet<string>
): Promise<Set<string>> => {
  // Only what a space the account is in says now is taken.
  const reached = new Set(joined.has(spaceId) ? [spaceId] : []);
  const links = new Map<string, Promise<boolean>>();
  const linked = (parentId: string, childId: string) => {
    const key = `${parentId} ${childId}`;
    let read = links.get(key);
    if (!read) {
      read = io.readLink(parentId, childId).then((content) => isListed(content ?? undefined));
      links.set(key, read);
    }
    return read;
  };
  const grow = async (): Promise<void> => {
    const next = Array.from(subspaces).filter(
      ([id, parents]) =>
        !reached.has(id) && joined.has(id) && parents.some((parentId) => reached.has(parentId))
    );
    const found = await Promise.all(
      next.map(async ([id, parents]) =>
        (
          await Promise.all(
            parents.filter((parentId) => reached.has(parentId)).map((p) => linked(p, id))
          )
        ).some(Boolean)
      )
    );
    const added = next.filter((_, index) => found[index]).map(([id]) => id);
    added.forEach((id) => reached.add(id));
    if (added.length > 0) await grow();
  };
  await grow();
  return reached;
};

/**
 * The spaces whose members may join the room under a restricted rule. They
 * are the spaces the room names as its parents, with a valid server to join
 * through, that list the room in turn. A parent whose space the account
 * cannot see, or is not in now, is left out: that it lists the room cannot
 * be checked. When no named parent is left, as before, the space the
 * settings were opened in and the spaces still below it take their place,
 * those the account is in that list the room. Nothing is granted unseen:
 * the settings name the spaces after saving.
 */
export const allowedSpaces = async (
  io: AccessIO,
  spaceId: string | undefined,
  subspaces: Subspaces
): Promise<string[]> => {
  const named = (await io.readParents())
    .filter((event) => isListed(event?.content as ChildContent | undefined))
    .map((event) => event?.state_key)
    .filter((parentId): parentId is string => typeof parentId === 'string' && parentId !== '');
  const joined = await io.readJoined();
  const listing = async (candidates: string[]) => {
    const lists = await Promise.all(
      candidates.map(
        async (candidate) =>
          joined.has(candidate) && isListed((await io.readChild(candidate)) ?? undefined)
      )
    );
    return candidates.filter((_, index) => lists[index]);
  };
  let allowed = await listing(named);
  if (allowed.length === 0 && spaceId) {
    const reached = await reachedSpaces(io, spaceId, subspaces, joined);
    allowed = await listing([
      ...Array.from(subspaces.keys()).filter((id) => reached.has(id)),
      ...(reached.has(spaceId) ? [spaceId] : []),
    ]);
  }
  if (allowed.length === 0) {
    throw new Error(
      'This room is in no space whose members it could let in, so its access was left as it was.'
    );
  }
  return allowed;
};

/** The spaces whose members a saved rule lets join, in its allow list's order. */
export const spacesLetIn = (content: JoinRulesContent): string[] =>
  followsSpaces(content.join_rule) && Array.isArray(content.allow)
    ? content.allow
        .filter((entry) => entry?.type === MEMBERSHIP && typeof entry.room_id === 'string')
        .map((entry) => entry.room_id as string)
    : [];

/** One line naming the spaces whose members may join, such as "Members of A and B can join." */
export const spacesLine = (names: string[]): string | undefined => {
  if (names.length === 0) return undefined;
  const list =
    names.length === 1
      ? names[0]
      : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  return `Members of ${list} can join.`;
};

/**
 * The join rule to save, built on the one the homeserver has now: only the
 * rule and, for a rule that follows the room's spaces, the entries for those
 * spaces change. Every other field, and every other allow entry of a rule
 * that already followed its spaces, is kept.
 */
export const joinRulesToSave = async (
  io: AccessIO,
  joinRule: string,
  spaceId: string | undefined,
  subspaces: Subspaces
): Promise<JoinRulesContent> => {
  const spaces = followsSpaces(joinRule) ? await allowedSpaces(io, spaceId, subspaces) : [];
  const stored = await io.readJoinRules();
  // An event without a rule, such as an empty one, does not say who may join.
  if (stored && typeof stored.join_rule !== 'string') {
    throw new Error(
      'Who may join this room now could not be told from what the homeserver has, so its access was left as it was.'
    );
  }
  const now = stored ?? {};
  const content: JoinRulesContent = { ...now, join_rule: joinRule };
  if (followsSpaces(joinRule)) {
    // Entries of a rule that did not follow its spaces were not in force:
    // they are not brought into force by this change.
    const kept = followsSpaces(now.join_rule) && Array.isArray(now.allow) ? [...now.allow] : [];
    spaces.forEach((space) => {
      if (!kept.some((entry) => entry?.type === MEMBERSHIP && entry.room_id === space)) {
        kept.push({ type: MEMBERSHIP, room_id: space });
      }
    });
    content.allow = kept;
  }
  return content;
};

/** Whether someone may change who can join a room. */
export const canChangeJoinRule = (permissions: RoomPermissionsAPI, userId: string): boolean =>
  permissions.stateEvent(StateEvent.RoomJoinRules, userId);
