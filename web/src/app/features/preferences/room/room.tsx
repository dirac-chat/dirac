import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type {
  AccountSummary,
  JsonValue,
  RoomDetails,
  RoomSummary,
} from '../../../../backend/protocol.gen';
import { BackendError } from '../../../../backend/client';
import { useAccount, useCommand, useStreamItem, useStreamStatus } from '../../../../backend/hooks';
import type { IPowerLevels } from '../../../hooks/usePowerLevels';
import {
  OwnPermissions,
  useOwnPermissions,
  usePrivilegedCreators,
  useRoomDetails,
} from '../../../hooks/useRoomDetails';
import { packContentEqual } from '../../../utils/media/mergePackChanges';
import { useAct } from '../useAct';
import type { Content } from './access/addressList';

/** The room or space whose settings show, and what the account may change there. */
export type RoomHere = {
  who: AccountSummary;
  room: RoomSummary;
  /** Undefined until they have loaded: nothing may be changed before. */
  details?: RoomDetails;
  can: OwnPermissions;
  levels: IPowerLevels;
  /** Those above every level, in the versions of rooms that have them. */
  founders: Set<string>;
  /** "room" or "space", for what the pages say. */
  what: 'room' | 'space';
  /** The account is not the one open in the app. */
  foreign: boolean;
};

const RoomContext = createContext<RoomHere | undefined>(undefined);
export const RoomProvider = RoomContext.Provider;

export const useRoomHere = (): RoomHere => {
  const here = useContext(RoomContext);
  if (!here) throw new Error('No room is set');
  return here;
};

const NO_LEVELS: IPowerLevels = {};

export const useRoomAt = (who: AccountSummary, room: RoomSummary, foreign: boolean): RoomHere => {
  const details = useRoomDetails(room.roomId);
  const can = useOwnPermissions(details);
  const founders = usePrivilegedCreators(details);
  const levels = (details?.powerLevels as IPowerLevels | undefined) ?? NO_LEVELS;
  return useMemo(
    () => ({
      who,
      room,
      details,
      can,
      levels,
      founders,
      what: room.isSpace ? 'space' : 'room',
      foreign,
    }),
    [who, room, details, can, levels, founders, foreign]
  );
};

const asContent = (value: unknown): Content =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Content) : {};

const NOTHING: Content = {};

/**
 * The content of one state event of the room as it changes, empty where there
 * is no such event; undefined only until that is known.
 */
export const useStateContent = (type: string, stateKey = ''): Content | undefined => {
  const account = useAccount();
  const { roomId } = useRoomHere().room;
  const event = useStreamItem('roomState', { roomId, type }, account, stateKey);
  const known = useStreamStatus('roomState', { roomId, type }, account) !== 'loading';
  return useMemo(() => {
    if (event) return asContent(event.content);
    return known ? NOTHING : undefined;
  }, [event, known]);
};

/** How long a choice may show before the room says the same. */
const ECHO = 10_000;

/**
 * A value of the room, and what the user chose for it: that shows at once,
 * until the room says something new. A refused choice is taken back.
 */
export const useChosenValue = <T,>(now: T, write: (next: T) => Promise<unknown>) => {
  const doing = useAct();
  const { run } = doing;
  const [chosen, setChosen] = useState<{ value: T; over: T }>();
  useEffect(() => {
    setChosen((last) => (last && last.over !== now ? undefined : last));
  }, [now]);
  useEffect(() => {
    if (!chosen || doing.busy) return undefined;
    // What the room says counts, whatever became of the choice.
    const wait = setTimeout(() => setChosen(undefined), ECHO);
    return () => clearTimeout(wait);
  }, [chosen, doing.busy]);
  const choose = async (value: T) => {
    setChosen({ value, over: now });
    if (!(await run(() => write(value)))) setChosen(undefined);
  };
  return { value: chosen && chosen.over === now ? chosen.value : now, choose, ...doing };
};

/**
 * What the room holds, or what was just written over it, until the room says
 * something new.
 */
export const useWritten = <T extends object>(now: T): [T, (value: T) => void] => {
  const [written, setWritten] = useState<{ value: T; over: T }>();
  const waiting = !!written && packContentEqual(written.over, now);
  useEffect(() => {
    if (!written) return undefined;
    if (!waiting) {
      setWritten(undefined);
      return undefined;
    }
    const wait = setTimeout(() => setWritten(undefined), ECHO);
    return () => clearTimeout(wait);
  }, [written, waiting]);
  return [waiting ? written.value : now, (value) => setWritten({ value, over: now })];
};

const statePath = (roomId: string, type: string, stateKey: string): string =>
  `/_matrix/client/v3/rooms/${[roomId, 'state', type, stateKey].map(encodeURIComponent).join('/')}`;

/** Reads a state event from the homeserver itself; undefined where there is none. */
export const useReadState = () => {
  const command = useCommand();
  return useCallback(
    async (roomId: string, type: string, stateKey = ''): Promise<Content | undefined> => {
      try {
        const path = statePath(roomId, type, stateKey);
        return asContent(await command('raw.request', { method: 'GET', path }));
      } catch (error) {
        if (error instanceof BackendError && error.errcode === 'M_NOT_FOUND') return undefined;
        throw error;
      }
    },
    [command]
  );
};

/** The last change under way of each state event. */
const underWay = new Map<string, Promise<unknown>>();

/** Runs `act` once those before it of the same `key` are over, however they ended. */
const inTurn = async (key: string, act: () => Promise<void>): Promise<void> => {
  const own = (underWay.get(key) ?? Promise.resolve()).then(act, act);
  underWay.set(key, own);
  try {
    await own;
  } finally {
    if (underWay.get(key) === own) underWay.delete(key);
  }
};

/**
 * Changes a state event as the homeserver has it at that moment, not as this
 * page showed it: what others changed and what is not known here stays. Two
 * changes of one event go one after the other, or the second would write over
 * the first without having read it.
 */
export const useChangeState = () => {
  const command = useCommand();
  const read = useReadState();
  const account = useAccount();
  const { roomId } = useRoomHere().room;
  return useCallback(
    (type: string, change: (now: Content) => Content | Promise<Content>, stateKey = '') =>
      inTurn(JSON.stringify([account, roomId, type, stateKey]), async () => {
        const now = (await read(roomId, type, stateKey)) ?? {};
        const next = await change(now);
        if (packContentEqual(now, next)) return;
        await command('room.setState', { roomId, type, stateKey, content: next as JsonValue });
      }),
    [command, read, account, roomId]
  );
};
