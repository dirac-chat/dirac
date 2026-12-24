import { rateLimitedActions } from '../../utils/matrix';
import { isForbidden } from '../../utils/homeserverState';
import { BackendError } from '../../../backend/client';
import { ChildContent, isListed } from './spaceChildren';
import { nameInWords } from '../../utils/nameInWords';

type AllowEntry = { type?: unknown; room_id?: unknown; [key: string]: unknown };

export type JoinRules = {
  join_rule?: string;
  allow?: AllowEntry[];
  [key: string]: unknown;
};

/**
 * What moving a room reads and writes. Every read asks the homeserver, and
 * is made right before the write that starts from it.
 */
export type MoveIO = {
  /** A space's child event for a room; `undefined` when there is none. Rejects when it cannot be read. */
  readChild(spaceId: string, roomId: string): Promise<ChildContent | undefined>;
  writeChild(spaceId: string, roomId: string, content: ChildContent): Promise<unknown>;
  /** The room's join rule; `undefined` when it has none. Rejects when it cannot be read. */
  readJoinRules(roomId: string): Promise<JoinRules | undefined>;
  writeJoinRules(roomId: string, content: JoinRules): Promise<unknown>;
  /**
   * Whether the account may send a state event of a type in a room, decided
   * from its power levels read from the homeserver now; `undefined` when it
   * cannot be told. Rejects when they cannot be read.
   */
  mayChange(roomId: string, type: string): Promise<boolean | undefined>;
  /** A name to tell the user. */
  name(roomId: string): string;
};

/** A new order key for one room of the space it goes into. */
export type NewOrder = { roomId: string; order: string | undefined };

/** Join rules whose allow list names the spaces a room is in. */
export const followsSpaces = (joinRule: unknown): boolean =>
  joinRule === 'restricted' || joinRule === 'knock_restricted';

const MEMBERSHIP = 'm.room_membership';
const SPACE_CHILD = 'm.space.child';
const JOIN_RULES = 'm.room.join_rules';
const isMembershipOf = (entry: AllowEntry | undefined, roomId: string) =>
  entry?.type === MEMBERSHIP && entry.room_id === roomId;

/**
 * The allow list after a room moves from one space to another: the old
 * space's membership entry goes, the new one's comes, and every other entry
 * stays as it is. Entries are told apart by type and room, not by room alone.
 */
export const moveAllow = (allow: unknown, from: string, to: string): AllowEntry[] => {
  const entries = Array.isArray(allow) ? (allow as AllowEntry[]) : [];
  const kept = entries.filter((entry) => !isMembershipOf(entry, from));
  if (!kept.some((entry) => isMembershipOf(entry, to))) {
    kept.push({ type: MEMBERSHIP, room_id: to });
  }
  return kept;
};

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Whether the homeserver answered a write with a refusal. Any other failure,
 * such as a lost connection, leaves open whether the write was saved.
 */
const answered = (error: unknown) => error instanceof BackendError && error.code === 'matrix';

/** Writes new orders into a space, each from the event the homeserver has right before. */
const writeOrders = async (io: MoveIO, spaceId: string, orders: NewOrder[]) => {
  const failures = await rateLimitedActions(
    orders,
    async ({ roomId, order }) => {
      // Read again on every try: a retry after a rate limit starts from what
      // the homeserver has then, not from a copy taken before.
      const stored = await io.readChild(spaceId, roomId);
      // A link someone removed stays removed.
      if (!isListed(stored)) return;
      await io.writeChild(spaceId, roomId, { ...stored, order });
    },
    { stopOnFailure: true }
  );
  if (failures.length > 0) throw failures[0].error;
};

/**
 * Moves a room to another place on the page of a space. Within one space only the
 * orders change. Into another space, after checking from the homeserver what
 * the room's join rule is and that the account may make every change, one
 * step at a time, each only after the one before succeeded: the room is
 * listed in the new space, its join rule follows it if it names the spaces
 * whose members may join, and only then does the old space stop listing it.
 * A failure stops the move with a message that says what was done and what
 * was not, and the room is never left in neither space.
 */
export const moveRoom = async (
  io: MoveIO,
  move: {
    roomId: string;
    from: string;
    to: string;
    /**
     * Whether the account is in the room. The homeserver shows a room the
     * account left as it was when it left, so for such a room its own state
     * is not taken for what it is now.
     */
    joined: boolean;
    /**
     * The room's join rule: as last synced for a room the account is in,
     * checked against what the homeserver says; from the space's hierarchy
     * answer for one it is not in.
     */
    joinRule: string | undefined;
    /** The orders the space it goes into needs, the room's own among them. */
    orders: NewOrder[];
  }
): Promise<void> => {
  const { roomId, from, to, joined, joinRule, orders } = move;
  const room = nameInWords(io.name(roomId));
  const fromName = nameInWords(io.name(from));
  const toName = nameInWords(io.name(to));
  const read = async <T>(what: string, reading: () => Promise<T>): Promise<T> => {
    try {
      return await reading();
    } catch (error) {
      throw new Error(`${what} could not be read, so nothing was changed. (${reason(error)})`);
    }
  };

  // What the account may change is read from the homeserver, not taken from
  // what had synced when the room was dropped.
  const mayChange = (spaceOrRoom: string, type: string, whose: string) =>
    read(`What you may change in ${whose}`, () => io.mayChange(spaceOrRoom, type));
  if ((await mayChange(to, SPACE_CHILD, toName)) !== true) {
    throw new Error(`You may not change what ${toName} lists, so nothing was changed.`);
  }

  if (from === to) {
    const own = await read(`What ${toName} says about ${room}`, () => io.readChild(to, roomId));
    if (!isListed(own)) {
      throw new Error(`${toName} no longer lists ${room}, so nothing was changed.`);
    }
    try {
      await writeOrders(io, to, orders);
    } catch (error) {
      throw new Error(`The new order could not be saved in full. (${reason(error)})`);
    }
    return;
  }

  // Everything that decides whether the move may go ahead is checked before
  // the first write.
  if ((await mayChange(from, SPACE_CHILD, fromName)) !== true) {
    throw new Error(`You may not change what ${fromName} lists, so ${room} was not moved.`);
  }
  const source = await read(`What ${fromName} says about ${room}`, () =>
    io.readChild(from, roomId)
  );
  if (!isListed(source)) {
    throw new Error(`${fromName} no longer lists ${room}, so nothing was changed.`);
  }
  let rule: string | undefined;
  if (joined) {
    let rules: JoinRules | undefined;
    try {
      rules = await io.readJoinRules(roomId);
    } catch (error) {
      throw new Error(
        `Who may join ${room} could not be read, so it was not moved: the move could take away the way members of a space join it. (${reason(
          error
        )})`
      );
    }
    if (rules && typeof rules.join_rule !== 'string') {
      throw new Error(
        `Who may join ${room} could not be told from what the homeserver has, so it was not moved.`
      );
    }
    if (!rules && followsSpaces(joinRule)) {
      throw new Error(
        `Who may join ${room} could not be found, though it was last seen open to members of its spaces, so it was not moved.`
      );
    }
    rule = rules?.join_rule;
  } else {
    // What the homeserver shows of a room the account is not in may be from
    // when it left: it only has to agree with what the space says.
    const shown = await io.readJoinRules(roomId).catch(() => undefined);
    const stale = typeof shown?.join_rule === 'string' ? shown.join_rule : undefined;
    if (joinRule === undefined) {
      throw new Error(
        `Who may join ${room} could not be told, as you are not in it, so it was not moved.`
      );
    }
    if (stale !== undefined && stale !== joinRule) {
      throw new Error(
        `What the homeserver last showed you of who may join ${room} and what its space says now disagree, so it was not moved.`
      );
    }
    rule = joinRule;
  }
  const restricted = followsSpaces(rule);
  // A room the account is not in shows its power levels from when it left.
  const mayJoinRule = restricted && joined ? await mayChange(roomId, JOIN_RULES, room) : undefined;
  if (restricted && mayJoinRule !== true) {
    throw new Error(
      mayJoinRule === false
        ? `Only members of its spaces may join ${room}, and you may not change who may join it, so it was not moved.`
        : `Only members of its spaces may join ${room}, and whether you may change that could not be told, so it was not moved.`
    );
  }

  // 1. Listed in the new space. A space that lists it already keeps what its
  // own event says, and only the order changes.
  const own = orders.find((change) => change.roomId === roomId);
  const there = await read(`What ${toName} says about ${room}`, () => io.readChild(to, roomId));
  const content: ChildContent = { ...(isListed(there) ? there : source) };
  delete content.order;
  if (own?.order !== undefined) content.order = own.order;
  try {
    await io.writeChild(to, roomId, content);
  } catch (error) {
    throw new Error(
      answered(error)
        ? `${toName} refused to list ${room}, so nothing was changed. (${reason(error)})`
        : `Whether ${toName} lists ${room} now is not known: the answer was lost, so the change may have been saved. Nothing else was changed, and ${fromName} still lists it. (${reason(
            error
          )})`
    );
  }
  const stillIn = `${room} was added to ${toName} and is still listed in ${fromName}`;
  try {
    await writeOrders(
      io,
      to,
      orders.filter((change) => change.roomId !== roomId)
    );
  } catch (error) {
    throw new Error(
      answered(error)
        ? `${stillIn}, but the new order in ${toName} was not saved in full. (${reason(error)})`
        : `${stillIn}, but whether the new order in ${toName} was saved in full is not known: an answer was lost. (${reason(
            error
          )})`
    );
  }

  // 2. Who may join follows the room into the new space: the rule is read
  // again right before it is written, so a newer one is never overwritten
  // with an older one.
  let accessChanged = false;
  if (restricted) {
    let now: JoinRules | undefined;
    try {
      now = await io.readJoinRules(roomId);
    } catch (error) {
      throw new Error(
        `${stillIn}. Who may join it could not be read again, so it was not changed. (${reason(
          error
        )})`
      );
    }
    if (now && followsSpaces(now.join_rule)) {
      const allow = moveAllow(now.allow, from, to);
      const unchanged =
        Array.isArray(now.allow) &&
        allow.length === now.allow.length &&
        allow.every((entry, index) => entry === now?.allow?.[index]);
      if (!unchanged) {
        try {
          await io.writeJoinRules(roomId, { ...now, allow });
        } catch (error) {
          throw new Error(
            answered(error)
              ? `${stillIn}. The change to who may join it, to name ${toName} in place of ${fromName}, was refused. (${reason(
                  error
                )})`
              : `${stillIn}. Whether who may join it now names ${toName} in place of ${fromName} is not known: the answer was lost, so the change may have been saved. (${reason(
                  error
                )})`
          );
        }
        accessChanged = true;
      }
    }
  }

  // 3. Taken out of the old space, unless someone already did. Who may join
  // is read once more right before: a room that became open to members of
  // its spaces meanwhile, without the new space among them, stays listed in
  // the old one.
  if (joined) {
    let now: JoinRules | undefined;
    try {
      now = await io.readJoinRules(roomId);
      if (now && typeof now.join_rule !== 'string') throw new Error('it has no rule');
    } catch (error) {
      throw new Error(
        `${stillIn}: who may join it could not be read again, so it was left in ${fromName}. (${reason(
          error
        )})`
      );
    }
    const carried =
      Array.isArray(now?.allow) && now.allow.some((entry) => isMembershipOf(entry, to));
    if (followsSpaces(now?.join_rule) && !carried) {
      throw new Error(
        `${stillIn}: only members of its spaces may join it now, and ${toName} is not among them, so it was left in ${fromName}.`
      );
    }
  }
  const changed = accessChanged
    ? ` Who may join it was changed to name ${toName} in place of ${fromName}.`
    : '';
  const still = await io.readChild(from, roomId).catch((error) => {
    throw new Error(
      `${stillIn}: what ${fromName} says about it could not be read again, so it was left there.${changed} (${reason(
        error
      )})`
    );
  });
  if (!isListed(still)) return;
  try {
    await io.writeChild(from, roomId, {});
  } catch (error) {
    if (!answered(error)) {
      throw new Error(
        `${room} was added to ${toName}, but whether it was taken out of ${fromName} is not known: the answer was lost, so the change may have been saved.${changed} (${reason(
          error
        )})`
      );
    }
    // A space that refuses the account cannot be finished from its menu either.
    const next = isForbidden(error)
      ? `You may no longer change what ${fromName} lists, so an admin of ${fromName} has to remove it there.`
      : `Use Remove in its menu in ${fromName} to finish the move.`;
    throw new Error(
      `${stillIn}: ${fromName} refused to let it go.${changed} ${next} (${reason(error)})`
    );
  }
};
