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
 * Every account data event the device holds, of the account or of one room
 * or space, as its running sync stored it. Never a sync of its own: that
 * could take the device's room keys and verification messages away from its
 * running sync on some homeservers.
 */
export const readDeveloperAccountData = async (command: RunCommand, roomId?: string) => {
  const entries = await command('account.listData', { roomId });
  const result = new Map<string, EventContent>();
  entries.forEach(({ type, content }) => {
    if (isEventContent(content)) result.set(type, content);
  });
  return result;
};
