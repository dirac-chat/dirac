import { RoomType, StateEvent } from '../../../types/matrix/room';
import { getMxIdServer } from '../../utils/matrix';
import { CreateRoomAccess } from './types';
import { JsonValue } from '../../../backend/protocol.gen';
import type { RunCommand } from '../../../backend/hooks';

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

export const createVoiceRoomPowerLevelsOverride = () => ({
  events: {
    [StateEvent.GroupCallMemberPrefix]: 0,
  },
});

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
export const createRoom = async (
  command: RunCommand,
  ownUserId: string,
  data: CreateRoomData
): Promise<string> => {
  const initialState: StateEventInit[] = [];

  if (data.encryption) {
    initialState.push(createRoomEncryptionState());
  }

  if (data.parent) {
    const via = await command('room.via', { roomId: data.parent }).catch(() => [] as string[]);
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
    power_level_content_override:
      data.type === RoomType.Call ? createVoiceRoomPowerLevelsOverride() : undefined,
    initial_state: initialState,
  };

  if (data.type === RoomType.Space) {
    options.power_level_content_override = createSpacePowerLevelsOverride();
  }

  // Dropping what is undefined keeps the request to what was chosen.
  const request = JSON.parse(JSON.stringify(options)) as JsonValue;
  const { roomId } = await command('room.create', { request });

  if (data.parent) {
    await command('room.setState', {
      roomId: data.parent,
      type: StateEvent.SpaceChild,
      stateKey: roomId,
      content: {
        auto_join: false,
        suggested: false,
        via: [getMxIdServer(ownUserId) ?? ''],
      },
    });
  }

  return roomId;
};
