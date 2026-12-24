import { BackendError } from '../../../backend/client';
import type { JsonValue } from '../../../backend/protocol.gen';
import { StateEvent } from '../../../types/matrix/room';
import { ErrorCode } from '../../cs-errorcode';
import type { ReadHomeserverState, StateContent } from '../../utils/homeserverState';
import { waitInWords } from '../../utils/common';
import { isListed } from '../space-rooms/spaceChildren';
import { Draft, Parent, createRequest } from './draft';

/** What making a room asks of the account's homeserver. */
export type CreateIO = {
  read: ReadHomeserverState;
  write: (
    roomId: string,
    type: string,
    stateKey: string,
    content: StateContent
  ) => Promise<unknown>;
  /**
   * Writes into a room that was just made, also before the app has heard of
   * it: a homeserver's sync can take long to bring it.
   */
  writeNew: (roomId: string, type: string, content: StateContent) => Promise<unknown>;
  /** Servers a room can be reached through. */
  via: (roomId: string) => Promise<string[]>;
  create: (request: JsonValue) => Promise<{ roomId: string }>;
  /**
   * Resolves once the app has heard of a room it made, or after it waited
   * long enough: it can be shown from then on.
   */
  arrived: (roomId: string) => Promise<void>;
  /** Uploads the picture chosen: its `mxc:` address. */
  picture?: () => Promise<string>;
  /** The account's own server. */
  server: string;
};

/** What is still to be done for a room that was made. */
export type RepairKind = 'listing' | 'calls';

/**
 * A room that was made, with what went wrong after that. It is not made
 * again: that would be a second one.
 */
export type LeftOver = {
  roomId: string;
  name: string;
  /** The space it was made in. */
  parentId?: string;
  /** Why each thing still to be done failed the last time. */
  problems: Partial<Record<RepairKind, string>>;
};

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Each device in a call says so with a state event of this type. */
const CALL_MEMBER = StateEvent.GroupCallMemberPrefix;

/** The homeserver has no rights to tell for the room. */
class NoRights extends Error {
  constructor() {
    super('its rights could not be read');
  }
}

/**
 * Lets members join the calls of a room: what they send for it needs no
 * higher level than theirs. The levels are read as the homeserver made them
 * and written back with this one changed, never named when the room is made.
 */
export const letMembersCall = async (io: CreateIO, roomId: string): Promise<void> => {
  const levels = await io.read(roomId, StateEvent.RoomPowerLevels, '');
  if (!levels) throw new NoRights();
  const members = typeof levels.users_default === 'number' ? levels.users_default : 0;
  const events = (levels.events ?? {}) as Record<string, unknown>;
  if (events[CALL_MEMBER] === members) return;
  await io.writeNew(roomId, StateEvent.RoomPowerLevels, {
    ...levels,
    events: { ...events, [CALL_MEMBER]: members },
  });
};

/** Lists a room in a space, unless it is there already. */
export const listInSpace = async (io: CreateIO, spaceId: string, roomId: string): Promise<void> => {
  if (isListed(await io.read(spaceId, StateEvent.SpaceChild, roomId))) return;
  await io.write(spaceId, StateEvent.SpaceChild, roomId, {
    auto_join: false,
    suggested: false,
    via: [io.server],
  });
};

/** The pauses before each new try to write into a room that was just made. */
const NEW_ROOM_PAUSES_MS = [300, 600, 1200];

/** How a homeserver answers that does not have all of a new room in place yet. */
const notThereYet = (error: unknown): boolean =>
  error instanceof BackendError && (error.matrix?.status === 403 || error.matrix?.status === 404);

/**
 * The same for a room made a moment ago: a homeserver that does not know the
 * room, or the account's rights in it, yet is asked again a few times.
 */
const letMembersCallInNew = async (
  io: CreateIO,
  roomId: string,
  pauses = NEW_ROOM_PAUSES_MS
): Promise<void> => {
  try {
    await letMembersCall(io, roomId);
  } catch (error) {
    const [pause, ...later] = pauses;
    if (pause === undefined || !(error instanceof NoRights || notThereYet(error))) throw error;
    await new Promise((resolve) => {
      setTimeout(resolve, pause);
    });
    await letMembersCallInNew(io, roomId, later);
  }
};

/** Tries once more what is left of one kind: what remains after it, or nothing. */
export const repair = async (
  io: CreateIO,
  left: LeftOver,
  kind: RepairKind,
  justMade = false
): Promise<LeftOver | undefined> => {
  const problems = { ...left.problems };
  try {
    if (kind === 'calls') await (justMade ? letMembersCallInNew : letMembersCall)(io, left.roomId);
    else if (left.parentId) await listInSpace(io, left.parentId, left.roomId);
    delete problems[kind];
  } catch (error) {
    problems[kind] = reasonOf(error);
  }
  return Object.keys(problems).length > 0 ? { ...left, problems } : undefined;
};

/**
 * Makes the room of a draft, one step after the other: its picture, the way
 * to the space it is in, the room itself in a single request, its calls, and
 * its place in the space. Rejects while there is no room yet; after that it
 * says what is left to do.
 */
export const createRoom = async (
  io: CreateIO,
  draft: Draft,
  { version, spaceId }: { version: string; spaceId?: string }
): Promise<{ roomId: string; left?: LeftOver }> => {
  const picture = await io.picture?.();
  let parent: Parent | undefined;
  if (spaceId) {
    const via = await io.via(spaceId).catch(() => [] as string[]);
    parent = { roomId: spaceId, via: via.length > 0 ? via : [io.server] };
  }
  const { roomId } = await io.create(createRequest(draft, { version, parent, picture }));

  const made: LeftOver = {
    roomId,
    name: draft.name.trim(),
    ...(spaceId && { parentId: spaceId }),
    problems: {},
  };
  const afterCalls = draft.kind === 'room' ? await repair(io, made, 'calls', true) : undefined;
  const left = spaceId ? await repair(io, afterCalls ?? made, 'listing') : afterCalls;
  return left ? { roomId, left } : { roomId };
};

export const ADDRESS_TAKEN = 'This address is taken.';

/** Why no room was made, in the homeserver's words, or how long to wait. */
export const createProblem = (error: unknown): string => {
  if (error instanceof BackendError && error.errcode === ErrorCode.M_LIMIT_EXCEEDED) {
    const wait = error.matrix?.retryAfterMs;
    if (!wait) return 'Too many rooms in a short time. Try again later.';
    return `Too many rooms in a short time. Try again in ${waitInWords(wait)}.`;
  }
  if (error instanceof BackendError && error.errcode === ErrorCode.M_ROOM_IN_USE) {
    return ADDRESS_TAKEN;
  }
  return reasonOf(error);
};

type RawRequest = (
  method: 'raw.request',
  params: { method: string; path: string }
) => Promise<unknown>;

/**
 * Whether an address is taken; `undefined` where the homeserver does not say
 * so: then making the room decides.
 */
export const isAddressTaken = async (
  command: RawRequest,
  address: string
): Promise<boolean | undefined> => {
  try {
    const answer = (await command('raw.request', {
      method: 'GET',
      path: `/_matrix/client/v3/directory/room/${encodeURIComponent(address)}`,
    })) as { room_id?: unknown } | null;
    return typeof answer?.room_id === 'string' ? true : undefined;
  } catch (error) {
    return error instanceof BackendError && error.matrix?.status === 404 ? false : undefined;
  }
};
