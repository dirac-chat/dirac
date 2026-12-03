import { BackendError } from '../../backend/client';
import { ErrorCode } from '../cs-errorcode';

export type StateContent = Record<string, unknown>;

type RawRequest = (
  method: 'raw.request',
  params: { method: string; path: string; query: [string, string][] }
) => Promise<unknown>;

/**
 * Reads one state event from the homeserver: its content, or `undefined`
 * when the room has no such event. What the sync store holds can be behind,
 * or missing for a room the account is not in, so a write that starts from
 * an event reads it here first. Any other failure rejects, and the write
 * that needed it must not happen.
 */
export type ReadHomeserverState = (
  roomId: string,
  type: string,
  stateKey: string
) => Promise<StateContent | undefined>;

export const homeserverStateReader =
  (command: RawRequest): ReadHomeserverState =>
  async (roomId, type, stateKey) => {
    const key = stateKey ? `/${encodeURIComponent(stateKey)}` : '';
    try {
      const content = await command('raw.request', {
        method: 'GET',
        path: `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state/${encodeURIComponent(
          type
        )}${key}`,
        query: [],
      });
      return content && typeof content === 'object' ? (content as StateContent) : {};
    } catch (error) {
      if (error instanceof BackendError && error.errcode === ErrorCode.M_NOT_FOUND) {
        return undefined;
      }
      throw error;
    }
  };

/** Every state event of a room, whole, as the homeserver has it now. */
export const homeserverRoomState =
  (command: RawRequest) =>
  async (
    roomId: string
  ): Promise<Array<{ type?: unknown; state_key?: unknown; content?: unknown }>> => {
    const events = await command('raw.request', {
      method: 'GET',
      path: `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state`,
      query: [],
    });
    if (!Array.isArray(events)) throw new Error('the homeserver sent no state');
    return events;
  };

/** Whether a read was refused because the account may not see the room. */
export const isForbidden = (error: unknown): boolean =>
  error instanceof BackendError && error.errcode === ErrorCode.M_FORBIDDEN;
