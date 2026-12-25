import { useState } from 'react';
import { useCommand } from '../../backend/hooks';
import { useAct } from '../features/preferences/useAct';
import { useRoomNavigate } from './useRoomNavigate';
import { useRoomSummary } from './useRooms';

export type LinkedRoom = {
  joined: boolean;
  joining: boolean;
  /** Why it could not be joined; empty where nobody said why, and gone once it is joined. */
  problem?: string;
  /** Opens the room, or joins it first. */
  go: () => void;
};

/**
 * The room that another one names as the one before or after it, to join or
 * to open at `eventId`. The servers in the room that names it know of it.
 */
export const useLinkedRoom = (from: string, to: string, eventId?: string): LinkedRoom => {
  const command = useCommand();
  const { navigateRoom } = useRoomNavigate();
  const known = useRoomSummary(to);
  const { busy, problem, run } = useAct();
  // What the join answered, which the room list can be late to have.
  const [answer, setAnswer] = useState<{ to: string; roomId: string }>();
  const entered = answer?.to === to ? answer.roomId : undefined;
  const joined = known?.membership === 'joined' || entered !== undefined;

  const join = async () => {
    const via = await command('room.via', { roomId: from }).catch((): string[] => []);
    const { roomId } = await command('room.join', { idOrAlias: to, via });
    setAnswer({ to, roomId });
  };

  return {
    joined,
    joining: busy,
    problem: joined ? undefined : problem,
    go: () => {
      if (joined) navigateRoom(entered ?? to, eventId);
      else run(join);
    },
  };
};
