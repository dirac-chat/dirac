import React from 'react';
import { useSetRoomNotificationOverrides } from '../../../../state/hooks/roomNotificationOverrides';
import {
  ROOM_NOTIFICATION_SYNC_COPY,
  useRoomNotificationSyncController,
} from '../../../../state/hooks/roomNotificationSync';
import { useRoomNotificationOverride } from '../../../../hooks/useNotificationSettings';
import type { RoomNotificationOverride } from '../../../../notifications/types';
import { JoinList } from '../../JoinList';
import { GridLine, LevelGrid } from '../../LevelGrid';
import { levelName, levelOf, regularOf, specialOf } from '../../levels';
import { useFollow } from '../../links';
import { LinkRow, Section, Toggle } from '../../rows';
import { useLevels, type Level } from '../../store';
import { useRoomHere } from '../room';

/** What of the room notifies the account, where it does not go as usual. */
export function MineNotificationsPage() {
  const { room, who } = useRoomHere();
  const { roomId } = room;
  const own = useRoomNotificationOverride(roomId);
  const set = useSetRoomNotificationOverrides();
  const controller = useRoomNotificationSyncController();
  const [levels] = useLevels(who.account);
  const follow = useFollow();
  const change = (patch: Partial<RoomNotificationOverride>) =>
    set({ type: 'UPDATE', roomId, updater: (now) => ({ ...now, ...patch }) });

  const usual = room.isDirect
    ? levels[room.encrypted ? 'levels.encryptedDm' : 'levels.dm']
    : levels[room.encrypted ? 'levels.encryptedRoom' : 'levels.room'];
  const regular = levelOf(own.regularMessages);
  const special = levelOf(own.specialMessages);
  const lines: GridLine<'regular' | 'special'>[] = [
    { kind: 'regular', name: 'Any message', value: regular ? [regular] : [], usual },
    {
      kind: 'special',
      name: 'Mentions and keywords',
      value: special ? [special] : [],
      usual: levels['levels.userMention'],
    },
  ];
  const choose = (line: 'regular' | 'special', level: Level | undefined) =>
    change(
      line === 'regular'
        ? { regularMessages: level && regularOf(level) }
        : { specialMessages: level && specialOf(level) }
    );
  return (
    <>
      <Section title="What notifies you here">
        <JoinList controller={controller} copy={ROOM_NOTIFICATION_SYNC_COPY} />
        <Toggle
          title="Mute this room"
          value={own.muted === true}
          onChange={(muted) => change({ muted: muted || undefined })}
        />
        <LevelGrid lines={lines} withUsual disabled={own.muted === true} onChange={choose} />
        <Toggle
          title="Let @room notify you"
          value={!own.suppressAtRoom}
          disabled={own.muted === true}
          onChange={(notifies) => change({ suppressAtRoom: notifies ? undefined : true })}
        />
      </Section>
      <Section title="As usual">
        <LinkRow
          title={
            room.isDirect
              ? 'Your usual setting for direct messages'
              : 'Your usual setting for rooms'
          }
          shown={usual && levelName(usual)}
          onClick={() => follow({ page: 'notifications', account: who.account })}
        />
      </Section>
    </>
  );
}
