import type { RunCommand } from '../../../../backend/hooks';
import type { JsonValue } from '../../../../backend/protocol.gen';
import { homeserverRoomState } from '../../../utils/homeserverState';

export type EventContent = { [key: string]: JsonValue };
export const isEventContent = (value: unknown): value is EventContent =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export type DeveloperStateEvent = EventContent & {
  type: string;
  state_key: string;
  content: EventContent;
};

/** A complete snapshot, including event types the normal sync doesn't request. */
export const readDeveloperState = async (command: RunCommand, roomId: string) => {
  const events = await homeserverRoomState(command)(roomId);
  const state = new Map<string, Map<string, DeveloperStateEvent>>();
  events.forEach((event) => {
    if (
      !isEventContent(event) ||
      typeof event.type !== 'string' ||
      event.type === 'm.room.member' ||
      typeof event.state_key !== 'string' ||
      !isEventContent(event.content)
    ) {
      return;
    }
    const keys = state.get(event.type) ?? new Map<string, DeveloperStateEvent>();
    keys.set(event.state_key, event as DeveloperStateEvent);
    state.set(event.type, keys);
  });
  return state;
};

/**
 * The individual account data endpoints require a known type. An initial
 * sync filtered to account data discovers types written by any client.
 * This is a snapshot for the editor and does not advance the SDK's sync.
 */
export const readDeveloperAccountData = async (command: RunCommand, roomId?: string) => {
  const none = { types: [] };
  const filter = {
    presence: none,
    account_data: roomId ? none : {},
    room: {
      // Some homeservers apply the room filter to account data events,
      // which have no room_id. Select the room from the response instead.
      ...(roomId ? {} : { rooms: [] }),
      // Scope the state filter too, so different rooms get separate sync
      // snapshots on servers that cache identical initial sync requests.
      state: roomId ? { ...none, rooms: [roomId] } : none,
      timeline: none,
      ephemeral: none,
    },
  };
  const response = await command('raw.request', {
    method: 'GET',
    path: '/_matrix/client/v3/sync',
    query: [
      ['filter', JSON.stringify(filter)],
      ['timeout', '0'],
      ['set_presence', 'offline'],
    ],
  });
  if (!isEventContent(response) || typeof response.next_batch !== 'string') {
    throw new Error('The homeserver did not return account data.');
  }
  let data = response.account_data;
  if (roomId) {
    const { rooms } = response;
    const joined = isEventContent(rooms) ? rooms.join : undefined;
    const room = isEventContent(joined) ? joined[roomId] : undefined;
    data = isEventContent(room) ? room.account_data : undefined;
  }
  const events = isEventContent(data) && Array.isArray(data.events) ? data.events : [];
  const result = new Map<string, EventContent>();
  events.forEach((event) => {
    if (isEventContent(event) && typeof event.type === 'string' && isEventContent(event.content)) {
      result.set(event.type, event.content);
    }
  });
  return result;
};
