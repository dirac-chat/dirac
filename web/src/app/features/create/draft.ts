import type { JsonValue } from '../../../backend/protocol.gen';
import { StateEvent } from '../../../types/matrix/room';
import { CALL_ROOM_TYPE } from '../../state/rooms';
import {
  creatorsSupported,
  knockRestrictedSupported,
  knockSupported,
  restrictedSupported,
} from '../../utils/matrix';

/*
 * What the box "Create a room" (or a space) asks for, and the request that
 * comes of it.
 */

export type CreateKind = 'room' | 'space';

/** Who can join: the members of the space it is made in, those invited, or anyone. */
export type Access = 'space' | 'private' | 'public';

export type Draft = {
  kind: CreateKind;
  /** A room to talk in, instead of one to write in. */
  voice: boolean;
  name: string;
  topic: string;
  access: Access;
  /** What the user last said, or yes: `offers` says whether it is asked at all. */
  encrypt: boolean;
  /** The part of the address before the server; `undefined` while it follows the name. */
  address?: string;
  /** On the homeserver's list of public rooms. */
  listed: boolean;
  founders: string[];
  knock: boolean;
  federate: boolean;
  /** `undefined` leaves the choice to the homeserver. */
  version?: string;
};

export const newDraft = (kind: CreateKind, inSpace: boolean, voice = false): Draft => ({
  kind,
  voice: kind === 'room' && voice,
  name: '',
  topic: '',
  access: inSpace ? 'space' : 'private',
  encrypt: true,
  listed: false,
  founders: [],
  knock: false,
  federate: true,
});

/** What can be chosen, by where it is made and by the version it will have. */
export type Offers = {
  access: Access[];
  encrypt: boolean;
  address: boolean;
  founders: boolean;
  knock: boolean;
};

/** Who can join a room of this version, as chosen or as near to it as can be. */
export const accessOf = ({ access }: Draft, inSpace: boolean, version: string): Access =>
  access === 'space' && !(inSpace && restrictedSupported(version)) ? 'private' : access;

export const offersOf = (draft: Draft, inSpace: boolean, version: string): Offers => {
  const access = accessOf(draft, inSpace, version);
  return {
    access:
      inSpace && restrictedSupported(version)
        ? ['space', 'private', 'public']
        : ['private', 'public'],
    // Anyone may walk in and read there; a space has no messages.
    encrypt: draft.kind === 'room' && access !== 'public',
    address: access === 'public',
    founders: creatorsSupported(version),
    knock:
      (access === 'private' && knockSupported(version)) ||
      (access === 'space' && knockRestrictedSupported(version)),
  };
};

const LONGEST_ADDRESS = 255;

/** What is typed, as an address takes it: small letters, numbers and `. _ = -`. */
export const addressText = (typed: string): string =>
  typed
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9._=-]/g, '');

/** The address made of a name: no dash is left where something fell out. */
export const addressOfName = (name: string): string =>
  addressText(name.trim())
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '');

export const addressOf = ({ address, name }: Draft): string => address ?? addressOfName(name);

/** Whether `#address:server` is as long as an address may be, or shorter. */
export const addressFits = (address: string, server: string): boolean =>
  address.length + server.length + 2 <= LONGEST_ADDRESS;

/** The state event that turns encryption on, for every way a room is made. */
export const encryptionState = () => ({
  type: 'm.room.encryption',
  state_key: '',
  content: { algorithm: 'm.megolm.v1.aes-sha2' },
});

/** The space a room is made in, with servers to reach it through. */
export type Parent = { roomId: string; via: string[] };

const joinRules = (access: Access, knock: boolean, parent: Parent | undefined): JsonValue => {
  if (access === 'public') return { join_rule: 'public' };
  if (access === 'space' && parent) {
    return {
      join_rule: knock ? 'knock_restricted' : 'restricted',
      allow: [{ type: 'm.room_membership', room_id: parent.roomId }],
    };
  }
  return { join_rule: knock ? 'knock' : 'invite' };
};

/**
 * The body of `POST /createRoom`: only what was chosen is in it. `version` is
 * the one the room will have, which decides what can be chosen.
 *
 * Its rights never hold an `events` map: that would take the place of the
 * homeserver's whole list, and give members what belongs to admins.
 */
export const createRequest = (
  draft: Draft,
  { version, parent, picture }: { version: string; parent?: Parent; picture?: string }
): JsonValue => {
  const { kind, voice, listed, founders, federate } = draft;
  const access = accessOf(draft, !!parent, version);
  const offers = offersOf(draft, !!parent, version);
  const name = draft.name.trim();
  const topic = draft.topic.trim();
  const address = addressOf(draft);

  const creation: Record<string, JsonValue> = {};
  if (kind === 'space') creation.type = 'm.space';
  else if (voice) creation.type = CALL_ROOM_TYPE;
  if (!federate) creation['m.federate'] = false;
  if (offers.founders && founders.length > 0) creation.additional_creators = founders;

  const state: JsonValue[] = [];
  if (offers.encrypt && draft.encrypt) state.push(encryptionState());
  if (parent) {
    state.push({
      type: StateEvent.SpaceParent,
      state_key: parent.roomId,
      content: { canonical: true, via: parent.via },
    });
  }
  if (kind === 'room' && voice) {
    state.push({ type: 'org.matrix.msc3401.call', state_key: '', content: {} });
  }
  state.push({
    type: StateEvent.RoomJoinRules,
    state_key: '',
    content: joinRules(access, offers.knock && draft.knock, parent),
  });
  if (picture) {
    state.push({ type: StateEvent.RoomAvatar, state_key: '', content: { url: picture } });
  }

  return {
    ...(draft.version && { room_version: draft.version }),
    name,
    ...(topic && { topic }),
    ...(offers.address && address && { room_alias_name: address }),
    ...(offers.address && listed && { visibility: 'public' }),
    ...(Object.keys(creation).length > 0 && { creation_content: creation }),
    initial_state: state,
    // Nobody but those who run it writes into a space.
    ...(kind === 'space' && { power_level_content_override: { events_default: 50 } }),
  };
};
