import { useAccount } from '../../../backend/hooks';
import type { RoomSummary } from '../../../backend/protocol.gen';
import { useRoomNotificationOverride } from '../../hooks/useNotificationSettings';
import type { RoomNotificationOverride } from '../../notifications/types';
import { useSetRoomNotificationOverrides } from '../../state/hooks/roomNotificationOverrides';
import { useRoomNotificationSyncController } from '../../state/hooks/roomNotificationSync';
import { RoomKind, levelName, levelOf, regularOf, specialOf } from '../preferences/levels';
import { Level, useLevels } from '../preferences/store';
import { NotifyOption, optionsIn, switchesIn } from './options';
import { CHANGED } from './texts';

export type NotifyGroup = {
  kind: RoomKind;
  name: string;
  options: (NotifyOption & { chosen: boolean })[];
};

/** What a room notifies about, what each choice would do, and the way to change it. */
export const useRoomNotifications = (
  room: Pick<RoomSummary, 'roomId' | 'isDirect' | 'encrypted'>,
  of?: string
) => {
  const open = useAccount();
  const [levels] = useLevels(of ?? open);
  const own = useRoomNotificationOverride(room.roomId);
  const set = useSetRoomNotificationOverrides();
  // Until the user has joined in, what is set here stays on this device.
  const { status } = useRoomNotificationSyncController();
  const hereOnly = status === 'off' || status === 'pending-join';
  const change = (patch: Partial<RoomNotificationOverride>) =>
    set({ type: 'UPDATE', roomId: room.roomId, updater: (now) => ({ ...now, ...patch }) });
  const atRoom = !own.suppressAtRoom;
  const group = (kind: RoomKind, name: string, chosen: Level | undefined): NotifyGroup => ({
    kind,
    name,
    options: optionsIn(kind, levels, room, atRoom).map((option) => ({
      ...option,
      chosen: option.level === chosen,
    })),
  });
  const regular = levelOf(own.regularMessages);
  const special = levelOf(own.specialMessages);
  let short: string | undefined;
  if (own.muted) short = 'Muted';
  else if (regular) short = levelName(regular);
  else if (special || !atRoom) short = CHANGED;
  return {
    groups: [
      group('regular', 'Any message', regular),
      group('special', 'Mentions and keywords', special),
    ],
    does: switchesIn(room, hereOnly),
    muted: own.muted === true,
    atRoom,
    /** What the room has of its own, in a word; nothing where all is as usual. */
    short,
    choose: (kind: RoomKind, level: Level | undefined) =>
      change(
        kind === 'regular'
          ? { regularMessages: level && regularOf(level) }
          : { specialMessages: level && specialOf(level) }
      ),
    setMuted: (muted: boolean) => change({ muted: muted || undefined }),
    setAtRoom: (notifies: boolean) => change({ suppressAtRoom: notifies ? undefined : true }),
  };
};
export type RoomNotifications = ReturnType<typeof useRoomNotifications>;
