import { rateLimitedActions } from '../../utils/matrix';
import { ChildContent, isListed } from './spaceChildren';

export type JoinRules = {
  join_rule?: string;
  allow?: Array<{ type?: string; room_id?: string }>;
  [key: string]: unknown;
};

/** What moving a room reads and writes. */
export type MoveIO = {
  /** Every child event of a space, whole; rejects when it cannot be read. */
  readChildren(spaceId: string): Promise<Map<string, ChildContent>>;
  writeChild(spaceId: string, roomId: string, content: ChildContent): Promise<unknown>;
  readJoinRules(roomId: string): Promise<JoinRules | undefined>;
  writeJoinRules(roomId: string, content: JoinRules): Promise<unknown>;
  /** A name to tell the user. */
  name(roomId: string): string;
};

/** A new order key for one room of the space it goes into. */
export type NewOrder = { roomId: string; order: string | undefined };

/** Join rules whose allow list names the spaces a room is in. */
export const followsSpaces = (joinRule: string | undefined): boolean =>
  joinRule === 'restricted' || joinRule === 'knock_restricted';

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Writes new orders into a space, from each child's stored event. */
const writeOrders = async (
  io: MoveIO,
  spaceId: string,
  contents: Map<string, ChildContent>,
  orders: NewOrder[]
) => {
  const failures = await rateLimitedActions(
    orders,
    async ({ roomId, order }) => {
      const stored = contents.get(roomId);
      // Only the stored event is the whole of it, and a link someone
      // removed since stays removed.
      if (!isListed(stored)) return;
      await io.writeChild(spaceId, roomId, { ...stored, order });
    },
    { stopOnFailure: true }
  );
  if (failures.length > 0) throw failures[0].error;
};

/**
 * Moves a room to another place in the lobby. Within one space only the
 * orders change. Into another space, one step at a time, each only after the
 * one before succeeded: the room is listed in the new space, then the join
 * rule that names the spaces it is in follows it, and only then does the old
 * space stop listing it, so a failure never leaves it in neither. A failure
 * stops the move with a message that says what was done and what was not.
 */
export const moveRoom = async (
  io: MoveIO,
  move: {
    roomId: string;
    from: string;
    to: string;
    /** The room's join rule as last known, for when it cannot be read. */
    joinRule: string | undefined;
    /** The orders the space it goes into needs, the room's own among them. */
    orders: NewOrder[];
  }
): Promise<void> => {
  const { roomId, from, to, joinRule, orders } = move;
  const room = io.name(roomId);

  if (from === to) {
    const contents = await io.readChildren(to);
    if (!isListed(contents.get(roomId))) {
      throw new Error(`${io.name(to)} no longer lists ${room}, so nothing was changed.`);
    }
    try {
      await writeOrders(io, to, contents, orders);
    } catch (error) {
      throw new Error(`The new order could not be saved in full. (${reason(error)})`);
    }
    return;
  }

  const fromName = io.name(from);
  const toName = io.name(to);
  const source = (await io.readChildren(from)).get(roomId);
  if (!source || !isListed(source)) {
    throw new Error(`${fromName} no longer lists ${room}, so nothing was changed.`);
  }
  const contents = await io.readChildren(to);

  // 1. Listed in the new space. A space that lists it already keeps what its
  // own event says, and only the order changes.
  const own = orders.find((change) => change.roomId === roomId);
  const there = contents.get(roomId);
  const content: ChildContent = { ...(there && isListed(there) ? there : source) };
  delete content.order;
  if (own?.order !== undefined) content.order = own.order;
  try {
    await io.writeChild(to, roomId, content);
  } catch (error) {
    throw new Error(
      `${room} could not be added to ${toName}, so nothing was changed. (${reason(error)})`
    );
  }
  const stillIn = `${room} was added to ${toName} and is still listed in ${fromName}`;
  try {
    await writeOrders(
      io,
      to,
      contents,
      orders.filter((change) => change.roomId !== roomId)
    );
  } catch (error) {
    throw new Error(
      `${stillIn}, but the order in ${toName} was not saved in full. (${reason(error)})`
    );
  }

  // 2. Who may join follows the room into the new space. The rule is read
  // fresh; the summary's may be behind.
  let rules: JoinRules | undefined;
  let unread: unknown;
  try {
    rules = await io.readJoinRules(roomId);
  } catch (error) {
    unread = error;
  }
  if (unread !== undefined ? followsSpaces(joinRule) : followsSpaces(rules?.join_rule)) {
    const notChanged = `${stillIn}; who may join it was not changed, so the members of ${toName} cannot join it through the space yet.`;
    if (unread !== undefined || !rules) {
      throw new Error(
        `${notChanged} (${
          unread !== undefined ? reason(unread) : 'its join rule could not be found'
        })`
      );
    }
    const allow = (rules.allow ?? []).filter((entry) => entry.room_id !== from);
    if (!allow.some((entry) => entry.room_id === to)) {
      allow.push({ type: 'm.room_membership', room_id: to });
    }
    try {
      await io.writeJoinRules(roomId, { ...rules, allow });
    } catch (error) {
      throw new Error(`${notChanged} (${reason(error)})`);
    }
  }

  // 3. Taken out of the old space.
  try {
    await io.writeChild(from, roomId, {});
  } catch (error) {
    throw new Error(`${stillIn}: it could not be taken out of ${fromName}. (${reason(error)})`);
  }
};
