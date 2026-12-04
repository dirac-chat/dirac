/* eslint-disable max-classes-per-file */
import { RoomType, StateEvent } from '../../../types/matrix/room';
import { getMxIdServer } from '../../utils/matrix';
import { CreateRoomAccess } from './types';
import { JsonValue } from '../../../backend/protocol.gen';
import type { RunCommand } from '../../../backend/hooks';
import { homeserverStateReader } from '../../utils/homeserverState';
import { isServerName } from '../../utils/serverName';
import { isListed } from '../../features/lobby/spaceChildren';

/**
 * A room that was created but could not be listed in the space it was
 * created in: it exists, outside the space, and listing it can be tried again.
 */
export class NotListedError extends Error {
  constructor(
    readonly roomId: string,
    readonly parentId: string,
    cause: unknown,
    /** Why the room's members could not be let into its calls, if that failed too. */
    readonly callsError?: Error
  ) {
    super(
      `It was created, but it could not be listed in the space, so it is not in the space yet. (${
        cause instanceof Error ? cause.message : String(cause)
      })`
    );
    this.name = 'NotListedError';
  }
}

/**
 * A room that was created, and listed in its space if it was created in one,
 * but whose members could not be let into its calls: that can be tried again.
 */
export class CallsNotAllowedError extends Error {
  constructor(
    readonly roomId: string,
    /** The space it was created in, if any. */
    readonly parentId: string | undefined,
    readonly callsError: Error
  ) {
    super(`Its members cannot join its calls yet: ${callsError.message}`);
    this.name = 'CallsNotAllowedError';
  }
}

/** What a created room has left to repair, kept for the lobby once its form closed. */
export type Unresolved = NotListedError | CallsNotAllowedError;

/**
 * The repairs left for room `roomId` that no lobby shows, the room being in
 * no space: the room's own view shows them.
 */
export const repairsOutsideSpaces = (left: Unresolved[], roomId: string): Unresolved[] =>
  left.filter((failure) => failure.roomId === roomId && failure.parentId === undefined);

/**
 * Lists a room in a space through the account's own server, unless the
 * space lists it already: the event is read from the homeserver first.
 */
export const listInSpace = async (
  command: RunCommand,
  parentId: string,
  roomId: string,
  ownUserId: string
): Promise<void> => {
  const stored = await homeserverStateReader(command)(parentId, StateEvent.SpaceChild, roomId);
  if (isListed(stored)) return;
  const ownServer = getMxIdServer(ownUserId);
  if (!ownServer) throw new Error('No server was found to reach the room through.');
  await command('room.setState', {
    roomId: parentId,
    type: StateEvent.SpaceChild,
    stateKey: roomId,
    content: { auto_join: false, suggested: false, via: [ownServer] },
  });
};

/**
 * What of a created room is left to repair: its listing in its space, and
 * letting its members into its calls.
 */
export type LeftToRepair = { listing: boolean; calls: boolean };

/** One of a created room's repairs. */
export type Repair = keyof LeftToRepair;

/** The room a form's repairs are for, with the failures it showed first. */
export type RepairedRoom = {
  roomId: string;
  parentId?: string;
  listingError?: unknown;
  callsError?: Error;
};

/**
 * A created room's repairs, run one at a time: while one runs, the other
 * cannot start, so neither ends reading the other as still to do when it is
 * done. A repair that fails stays to do, and its failure stays where it
 * shows. The room opens, which closes what offers the repairs, only when the
 * last one left succeeds.
 *
 * When the form closes (`close`), what is still left is handed on once, with
 * the latest failure of each repair: at once, or when the repair that runs
 * then ends, whatever its result. Nothing is handed on when nothing is left.
 */
export class Repairs {
  private left: LeftToRepair;

  private running: Repair | undefined;

  private readonly room: RepairedRoom | undefined;

  private handOn: ((unresolved: Unresolved) => void) | undefined;

  private handed = false;

  constructor(left: LeftToRepair, room?: RepairedRoom) {
    this.left = { ...left };
    this.room = room && { ...room };
  }

  /** The form closed: what is left goes to `keep`, once no repair runs. */
  close(keep: (unresolved: Unresolved) => void): void {
    this.handOn = keep;
    this.handOnLeft();
  }

  private handOnLeft(): void {
    const { room, handOn } = this;
    if (!handOn || !room || this.handed || this.running !== undefined) return;
    this.handed = true;
    const callsError = this.left.calls
      ? room.callsError ?? new Error('it could not be done')
      : undefined;
    if (this.left.listing && room.parentId) {
      handOn(new NotListedError(room.roomId, room.parentId, room.listingError, callsError));
    } else if (callsError) {
      handOn(new CallsNotAllowedError(room.roomId, room.parentId, callsError));
    }
  }

  /** Whether a repair runs now. */
  get busy(): boolean {
    return this.running !== undefined;
  }

  /** Whether `repair` is still to do. */
  needs(repair: Repair): boolean {
    return this.left[repair];
  }

  /** Starts `repair`: false while another runs, or when it is not to do. */
  begin(repair: Repair): boolean {
    if (this.running !== undefined || !this.left[repair]) return false;
    this.running = repair;
    return true;
  }

  /**
   * Ends `repair`, with its failure when it failed; true when it succeeded
   * and nothing is left: the room opens.
   */
  end(repair: Repair, succeeded: boolean, failure?: unknown): boolean {
    if (this.running === repair) this.running = undefined;
    if (succeeded) this.left = { ...this.left, [repair]: false };
    else if (this.room && failure !== undefined) {
      if (repair === 'listing') this.room.listingError = failure;
      else this.room.callsError = failure instanceof Error ? failure : new Error(String(failure));
    }
    this.handOnLeft();
    return succeeded && !this.left.listing && !this.left.calls;
  }
}

/**
 * A room created after its form was closed, but left out of its space, is
 * kept for the space's lobby to say so and offer to add it again.
 */
export const keepUnlisted = (
  error: unknown,
  open: boolean,
  keep: (error: Unresolved) => void
): void => {
  if (!open && error instanceof NotListedError) keep(error);
};

type StateEventInit = { type: string; state_key: string; content: Record<string, unknown> };

export const createRoomCreationContent = (
  type: RoomType | undefined,
  allowFederation: boolean,
  additionalCreators: string[] | undefined
): object => {
  const content: Record<string, unknown> = {};
  if (typeof type === 'string') {
    content.type = type;
  }
  if (allowFederation === false) {
    content['m.federate'] = false;
  }
  if (Array.isArray(additionalCreators)) {
    content.additional_creators = additionalCreators;
  }

  return content;
};

export const createRoomJoinRulesState = (
  access: CreateRoomAccess,
  parentId: string | undefined,
  knock: boolean
): StateEventInit => {
  let content: Record<string, unknown> = {
    join_rule: knock ? 'knock' : 'invite',
  };

  if (access === CreateRoomAccess.Public) {
    content = {
      join_rule: 'public',
    };
  }

  if (access === CreateRoomAccess.Restricted && parentId) {
    content = {
      join_rule: knock ? 'knock_restricted' : 'restricted',
      allow: [
        {
          type: 'm.room_membership',
          room_id: parentId,
        },
      ],
    };
  }

  return {
    type: StateEvent.RoomJoinRules,
    state_key: '',
    content,
  };
};

export const createRoomParentState = (parentId: string, via: string[]): StateEventInit => ({
  type: StateEvent.SpaceParent,
  state_key: parentId,
  content: {
    canonical: true,
    via,
  },
});

const createSpacePowerLevelsOverride = () => ({
  events_default: 50,
});

export const createRoomEncryptionState = () => ({
  type: 'm.room.encryption',
  state_key: '',
  content: {
    algorithm: 'm.megolm.v1.aes-sha2',
  },
});

export const createRoomCallState = () => ({
  type: 'org.matrix.msc3401.call',
  state_key: '',
  content: {},
});

type PowerLevelsContent = {
  events?: Record<string, number>;
  users_default?: number;
  [key: string]: unknown;
};

/**
 * Lets every member join the room's calls, which write a call membership of
 * their own. Only that one level is changed, after the room is made: an
 * `events` map in `power_level_content_override` replaces the homeserver's
 * whole default map, and with it the levels that keep the power levels,
 * history visibility, encryption, server ACLs and tombstone for admins.
 */
export const allowCallsForMembers = async (command: RunCommand, roomId: string): Promise<void> => {
  const path = `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state/${
    StateEvent.RoomPowerLevels
  }/`;
  const content = (await command('raw.request', { method: 'GET', path })) as PowerLevelsContent;
  const member = StateEvent.GroupCallMemberPrefix;
  const level = content.users_default ?? 0;
  if (content.events?.[member] === level) return;
  await command('raw.request', {
    method: 'PUT',
    path,
    body: { ...content, events: { ...content.events, [member]: level } } as JsonValue,
  });
};

export type CreateRoomData = {
  version: string;
  type?: RoomType;
  /** The space the room is created in. */
  parent?: string;
  access: CreateRoomAccess;
  name: string;
  topic?: string;
  aliasLocalPart?: string;
  encryption?: boolean;
  knock: boolean;
  allowFederation: boolean;
  additionalCreators?: string[];
};
export type CreatedRoom = {
  roomId: string;
  /** Why the room's members could not be let into its calls, if they could not. */
  callsError?: Error;
};

export const createRoom = async (
  command: RunCommand,
  ownUserId: string,
  data: CreateRoomData
): Promise<CreatedRoom> => {
  const initialState: StateEventInit[] = [];

  if (data.encryption) {
    initialState.push(createRoomEncryptionState());
  }

  const ownServer = getMxIdServer(ownUserId);
  if (data.parent) {
    // A parent link without a server to join through links nothing: with
    // none found, the account's own server is named.
    const found = await command('room.via', { roomId: data.parent }).catch(() => [] as string[]);
    const via = found.filter(isServerName);
    if (via.length === 0 && ownServer) via.push(ownServer);
    if (via.length === 0) throw new Error('No server was found to reach the space through.');
    initialState.push(createRoomParentState(data.parent, via));
  }

  if (data.type === RoomType.Call) {
    initialState.push(createRoomCallState());
  }

  initialState.push(createRoomJoinRulesState(data.access, data.parent, data.knock));

  const options: Record<string, unknown> = {
    room_version: data.version,
    name: data.name,
    topic: data.topic,
    room_alias_name: data.aliasLocalPart,
    creation_content: createRoomCreationContent(
      data.type,
      data.allowFederation,
      data.additionalCreators
    ),
    initial_state: initialState,
  };

  if (data.type === RoomType.Space) {
    options.power_level_content_override = createSpacePowerLevelsOverride();
  }

  // Dropping what is undefined keeps the request to what was chosen.
  const request = JSON.parse(JSON.stringify(options)) as JsonValue;
  const { roomId } = await command('room.create', { request });

  // Every room can have a call, not only voice rooms. The room stands
  // without it: a failure is reported, for the user to try again.
  let callsError: Error | undefined;
  if (data.type !== RoomType.Space) {
    await allowCallsForMembers(command, roomId).catch((error: unknown) => {
      callsError = error instanceof Error ? error : new Error(String(error));
    });
  }

  if (data.parent) {
    try {
      await listInSpace(command, data.parent, roomId, ownUserId);
    } catch (error) {
      throw new NotListedError(roomId, data.parent, error, callsError);
    }
  }

  return { roomId, callsError };
};
