import React from 'react';
import { config, toRem } from 'folds';
import type { RoomDetails, RoomSummary } from '../../../../backend/protocol.gen';
import { RoomIntro } from '../../../components/room-intro';
import type { SettingValue } from '../../../state/preferences';

type RoomStartProps = {
  room: RoomSummary;
  details: RoomDetails;
  direct: boolean;
  messageLayout: SettingValue<'messageLayout'>;
};

/** What the room is, above its first message and in line with the words of it. */
export function RoomStart({ room, details, direct, messageLayout }: RoomStartProps) {
  const { S400, S600, S700 } = config.space;
  const left = messageLayout === 'compact' ? S400 : toRem(64);
  return (
    <div data-room-intro style={{ padding: `${S700} ${S400} ${S600} ${left}` }}>
      <RoomIntro room={room} details={details} direct={direct} />
    </div>
  );
}
