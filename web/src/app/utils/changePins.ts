import type { RunCommand } from '../../backend/hooks';
import { retryQuietly } from './quietRetry';

const PINS = { type: 'm.room.pinned_events', stateKey: '' };

/** How long a change that was taken waits for sync to bring it back. */
const SYNCED_WITHIN_MS = 60_000;

type Wish = { pinned: boolean; sentAt?: number };
type RoomPins = { wishes: Map<string, Wish>; last: Promise<unknown> };

/** The changes under way, for each account's commands and each room. */
const changes = new WeakMap<RunCommand, Map<string, RoomPins>>();

const pinsOf = (command: RunCommand, roomId: string): RoomPins => {
  const rooms = changes.get(command) ?? new Map<string, RoomPins>();
  changes.set(command, rooms);
  const pins = rooms.get(roomId) ?? { wishes: new Map(), last: Promise.resolve() };
  rooms.set(roomId, pins);
  return pins;
};

/**
 * Pins or unpins a message. Changes of a room go one at a time, each made to
 * the list as the room has it then, with the changes asked for that sync has
 * not brought back yet. One the homeserver refuses for a while is tried
 * again until it is taken; the latest wish for a message stands. `shown`
 * are the pins on screen, for when the room's state has none to tell. Rejects
 * only when the homeserver refuses it for good.
 */
export const changePins = (
  command: RunCommand,
  roomId: string,
  eventId: string,
  pinned: boolean,
  shown: readonly string[]
): Promise<void> => {
  const pins = pinsOf(command, roomId);
  const wish: Wish = { pinned };
  pins.wishes.set(eventId, wish);

  const write = async (): Promise<void> => {
    if (pins.wishes.get(eventId) !== wish) return;
    const [state] = await command('room.getState', { roomId, ...PINS });
    const current = (state as { content?: { pinned?: unknown } } | undefined)?.content?.pinned;
    const now = Date.now();
    let next: string[] = (Array.isArray(current) ? current : shown).filter(
      (id): id is string => typeof id === 'string'
    );
    pins.wishes.forEach((asked, id) => {
      const old = asked.sentAt !== undefined && now - asked.sentAt > SYNCED_WITHIN_MS;
      if (old || (asked.sentAt !== undefined && next.includes(id) === asked.pinned)) {
        pins.wishes.delete(id);
        return;
      }
      // One not sent yet goes with its own turn.
      if (asked.sentAt === undefined && id !== eventId) return;
      next = next.filter((other) => other !== id);
      if (asked.pinned) next.push(id);
    });
    await command('room.setState', { roomId, ...PINS, content: { pinned: next } });
    wish.sentAt = Date.now();
  };

  const run = () =>
    retryQuietly(write).catch((error) => {
      if (pins.wishes.get(eventId) === wish) pins.wishes.delete(eventId);
      throw error;
    });
  const result = pins.last.then(run, run);
  pins.last = result.catch(() => undefined);
  return result;
};
