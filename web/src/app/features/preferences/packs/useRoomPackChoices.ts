import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RoomSummary } from '../../../../backend/protocol.gen';
import {
  useAccount,
  useCommand,
  useSignIn,
  useStreamItems,
  useStreamValue,
} from '../../../../backend/hooks';
import { useKeptRead } from '../../../hooks/useKeptRead';
import { usePackClient } from '../../../hooks/usePackClient';
import { PackAddress } from '../../../plugins/custom-emoji/PackAddress';
import { updateFavoritePacks } from '../../../plugins/custom-emoji/managePack';
import type { PackContent } from '../../../plugins/custom-emoji/types';
import { isPackDeleted } from '../../../utils/media/mergePackChanges';
import { AccountDataEvent } from '../../../../types/matrix/accountData';
import { reasonOf } from '../useAct';

const ROOM_PACK = 'im.ponies.room_emotes';

export type RoomPackChoice = {
  id: string;
  roomId: string;
  stateKey: string;
  /** Undefined for a room the account is not in. */
  room?: RoomSummary;
  /** Undefined once it is deleted, or while it is not known. */
  content?: PackContent;
  /** Whether it is offered in every room. */
  on: boolean;
  problem?: string;
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const idOf = (roomId: string, stateKey: string) => JSON.stringify([roomId, stateKey]);

/** The packs offered everywhere, by room and state key. */
const chosenIn = (content: unknown): Set<string> => {
  const rooms = isObject(content) && isObject(content.rooms) ? content.rooms : {};
  return new Set(
    Object.entries(rooms).flatMap(([roomId, keys]) =>
      isObject(keys)
        ? Object.keys(keys)
            .filter((key) => keys[key])
            .map((key) => idOf(roomId, key))
        : []
    )
  );
};

const without = <T>(all: Record<string, T>, id: string): Record<string, T> =>
  Object.fromEntries(Object.entries(all).filter(([other]) => other !== id));

type StateEvent = { state_key?: unknown; content?: unknown };

/**
 * Every pack of the account's rooms and spaces, and which of them it has
 * everywhere. Fifty rooms are asked about with one request.
 */
export const useRoomPackChoices = () => {
  const command = useCommand();
  const account = useAccount();
  const signIn = useSignIn();
  const client = usePackClient();
  const allRooms = useStreamItems('rooms', {}, account);
  const chosen = useStreamValue(
    'accountData',
    { type: AccountDataEvent.PoniesEmoteRooms },
    account
  );
  const joined = useMemo(
    () =>
      new Map(
        allRooms.filter((one) => one.membership === 'joined').map((one) => [one.roomId, one])
      ),
    [allRooms]
  );
  const roomIds = useMemo(() => [...joined.keys()].sort(), [joined]);
  const read = useKeptRead({
    view: [account, signIn ?? null, 'room-packs'],
    revision: roomIds,
    enabled: roomIds.length > 0,
    read: async () => {
      const answer = await command('room.getStates', { roomIds, type: ROOM_PACK });
      return answer.flatMap(({ roomId, events }) =>
        (events as StateEvent[]).flatMap(({ state_key: stateKey, content }) =>
          typeof stateKey === 'string' && isObject(content) && !isPackDeleted(content)
            ? [{ id: idOf(roomId, stateKey), roomId, stateKey, content: content as PackContent }]
            : []
        )
      );
    },
  });

  // What a press said, until the account says the same.
  const [pressed, setPressed] = useState<Record<string, boolean>>({});
  const [problems, setProblems] = useState<Record<string, string>>({});
  // One change after another: each reads what the one before it wrote.
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const choose = useCallback(
    ({ id, roomId, stateKey }: RoomPackChoice, on: boolean) => {
      setPressed((now) => ({ ...now, [id]: on }));
      setProblems((now) => without(now, id));
      const address = new PackAddress(roomId, stateKey);
      queue.current = queue.current
        .then(() => updateFavoritePacks(client, on ? [address] : [], on ? [] : [address]))
        .catch((error) => {
          setPressed((now) => without(now, id));
          setProblems((now) => ({ ...now, [id]: reasonOf(error) }));
        });
    },
    [client]
  );

  const kept = useMemo(() => chosenIn(chosen), [chosen]);
  useEffect(
    () =>
      setPressed((now) => {
        const open = Object.entries(now).filter(([id, on]) => kept.has(id) !== on);
        return open.length === Object.keys(now).length ? now : Object.fromEntries(open);
      }),
    [kept]
  );
  // One taken off stays in the list as long as the page shows, to be put back.
  const listed = useRef(new Set<string>());
  kept.forEach((id) => listed.current.add(id));
  const { data } = read;
  const packs = useMemo<RoomPackChoice[]>(() => {
    const isOn = (id: string) => pressed[id] ?? kept.has(id);
    const found = (data ?? []).map((one) => ({
      ...one,
      room: joined.get(one.roomId),
      on: isOn(one.id),
      problem: problems[one.id],
    }));
    const known = new Set(found.map((one) => one.id));
    // Those without a pack behind them are said as such once the rooms were read.
    const lost = data
      ? [...listed.current]
          .filter((id) => !known.has(id))
          .map((id) => {
            const [roomId, stateKey] = JSON.parse(id) as [string, string];
            const room = joined.get(roomId);
            return { id, roomId, stateKey, room, on: isOn(id), problem: problems[id] };
          })
      : [];
    const nameOf = ({ content }: RoomPackChoice) => {
      const name: unknown = content?.pack?.display_name;
      return typeof name === 'string' ? name : '';
    };
    return [
      ...found.sort(
        (a, b) =>
          (a.room?.name ?? '').localeCompare(b.room?.name ?? '') ||
          nameOf(a).localeCompare(nameOf(b)) ||
          a.id.localeCompare(b.id)
      ),
      ...lost,
    ];
    // `kept` stands for what `listed` holds.
  }, [data, joined, kept, pressed, problems]);

  return { packs, read, choose };
};
