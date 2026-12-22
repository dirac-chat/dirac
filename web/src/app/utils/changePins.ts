import type { RunCommand } from '../../backend/hooks';
import { retryQuietly } from './quietRetry';

const PINS = { type: 'm.room.pinned_events', stateKey: '' };

/** How long a change that was taken waits to show in a list that changed otherwise. */
const SYNCED_WITHIN_MS = 60_000;

type Wish = { pinned: boolean; sentAt?: number };
type RoomPins = {
  wishes: Map<string, Wish>;
  last: Promise<unknown>;
  /** The state event the last list written was made from, and the one it became. */
  from?: string;
  wrote?: string;
};

/**
 * The changes under way, for each account and room, whichever part of the UI
 * asked: two made at once from the timeline and the pin menu would write over
 * each other.
 */
const changes = new Map<string, Map<string, RoomPins>>();

const pinsOf = (account: string, roomId: string): RoomPins => {
  const rooms = changes.get(account) ?? new Map<string, RoomPins>();
  changes.set(account, rooms);
  const pins = rooms.get(roomId) ?? { wishes: new Map(), last: Promise.resolve() };
  rooms.set(roomId, pins);
  return pins;
};

/**
 * Says what sync brought: a change the list shows is settled, so that whoever
 * undoes it later is not overruled.
 */
export const pinsSynced = (account: string, roomId: string, list: readonly string[]): void => {
  const wishes = changes.get(account)?.get(roomId)?.wishes;
  wishes?.forEach((asked, id) => {
    if (asked.sentAt !== undefined && list.includes(id) === asked.pinned) wishes.delete(id);
  });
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
  account: string,
  roomId: string,
  eventId: string,
  pinned: boolean,
  shown: readonly string[]
): Promise<void> => {
  const pins = pinsOf(account, roomId);
  const wish: Wish = { pinned };
  pins.wishes.set(eventId, wish);

  const write = async (): Promise<void> => {
    if (pins.wishes.get(eventId) !== wish) return;
    const [state] = await command('room.getState', { roomId, ...PINS });
    const held = state as
      | {
          event_id?: string;
          content?: { pinned?: unknown };
          unsigned?: { replaces_state?: string };
        }
      | undefined;
    const current = held?.content?.pinned;
    // Nothing new since the last write, or that write itself or the one after
    // it: what was asked before is not in the list yet, or all of it is,
    // whatever others did to it since. Another event leaves it to the list
    // and the time.
    const behind = held?.event_id === pins.from;
    const caughtUp =
      pins.wrote !== undefined &&
      (held?.event_id === pins.wrote || held?.unsigned?.replaces_state === pins.wrote);
    const now = Date.now();
    let next: string[] = (Array.isArray(current) ? current : shown).filter(
      (id): id is string => typeof id === 'string'
    );
    pins.wishes.forEach((asked, id) => {
      if (asked.sentAt !== undefined) {
        const old = !behind && now - asked.sentAt > SYNCED_WITHIN_MS;
        if (caughtUp || old || next.includes(id) === asked.pinned) {
          pins.wishes.delete(id);
          return;
        }
      }
      // One not sent yet goes with its own turn.
      if (asked.sentAt === undefined && id !== eventId) return;
      next = next.filter((other) => other !== id);
      if (asked.pinned) next.push(id);
    });
    const content = { pinned: next };
    const written = await command('room.setState', { roomId, ...PINS, content });
    wish.sentAt = Date.now();
    pins.from = held?.event_id;
    pins.wrote = written.eventId;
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
