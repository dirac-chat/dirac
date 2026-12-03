import { BackendError } from '../../backend/client';
import { ErrorCode } from '../cs-errorcode';

export type StateContent = Record<string, unknown>;

type RawRequest = (
  method: 'raw.request',
  params: { method: string; path: string; query: [string, string][] }
) => Promise<unknown>;

/**
 * Reads one state event from the homeserver: its content, or `undefined`
 * when the room has no such event (a 404 with `M_NOT_FOUND`). What the sync
 * store holds can be behind, or missing for a room the account is not in, so
 * a write that starts from an event reads it here first. Any other answer,
 * a body that is not a JSON object or is an error among them, rejects, and
 * the write that needed it must not happen.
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
      if (!content || typeof content !== 'object' || Array.isArray(content)) {
        throw new Error('the homeserver sent no state content');
      }
      const { errcode } = content as { errcode?: unknown };
      if (typeof errcode === 'string') throw new Error(`the homeserver answered ${errcode}`);
      return content as StateContent;
    } catch (error) {
      if (
        error instanceof BackendError &&
        error.errcode === ErrorCode.M_NOT_FOUND &&
        error.matrix?.status === 404
      ) {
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
