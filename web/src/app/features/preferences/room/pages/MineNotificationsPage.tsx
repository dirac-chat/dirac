import React from 'react';
import {
  ROOM_NOTIFICATION_SYNC_COPY,
  useRoomNotificationSyncController,
} from '../../../../state/hooks/roomNotificationSync';
import { LevelList, OptionIcon, useRoomNotifications } from '../../../room-notifications';
import { JoinList } from '../../JoinList';
import { AT_ROOM_ICON, MUTE_ICON } from '../../levels';
import { useFollow } from '../../links';
import { LinkRow, Section, Toggle } from '../../rows';
import { useRoomHere } from '../room';

/** What of the room notifies the account, where it does not go as usual. */
export function MineNotificationsPage() {
  const { room, who } = useRoomHere();
  const of = useRoomNotifications(room, who.account);
  const controller = useRoomNotificationSyncController();
  const follow = useFollow();
  return (
    <>
      <Section title="What notifies you here">
        <JoinList controller={controller} copy={ROOM_NOTIFICATION_SYNC_COPY} />
        <Toggle
          before={<OptionIcon src={MUTE_ICON} filled={of.muted} />}
          title="Mute this room"
          note={of.does.mute}
          value={of.muted}
          onChange={of.setMuted}
        />
        {of.groups.map((group) => (
          <LevelList
            key={group.kind}
            group={group}
            disabled={of.muted}
            onChoose={(level) => of.choose(group.kind, level)}
          />
        ))}
        <Toggle
          before={<OptionIcon src={AT_ROOM_ICON} filled={of.atRoom} />}
          title="Let @room notify you"
          note={of.does.atRoom}
          value={of.atRoom}
          disabled={of.muted}
          onChange={of.setAtRoom}
        />
      </Section>
      <Section title="As usual">
        <LinkRow
          title="What notifies you in every chat"
          onClick={() => follow({ page: 'notifications', account: who.account })}
        />
      </Section>
    </>
  );
}
