import React from 'react';
import { Avatar, Text } from 'folds';
import { RoomAvatar } from '../../../components/room-avatar';
import * as page from '../../../features/explore-rooms/explore.css';
import { Act } from '../../../components/act';
import { ACT } from '../../../hooks/useMeantPress';
import { Topic } from '../../../components/topic';
import { useSetting, useTimeZone } from '../../../state/preferences';
import { roomAvatarMxc } from '../../../state/rooms';
import { nameInitials } from '../../../utils/common';
import { timeDateAndTime, timeHourMinute, today, yesterday } from '../../../utils/time';
import { InviteGroup, Invitation, NOBODY } from './invitations';
import { Answering } from './useInviteActs';
import * as css from './inbox.css';

/** The time of today, and the day with it for what is older. */
const useWhen = (): ((ts: number) => string) => {
  const [hour24Clock] = useSetting('clock24');
  const [dateFormatString] = useSetting('dateFormat');
  const zone = useTimeZone();
  return (ts) => {
    if (today(ts, zone)) return timeHourMinute(ts, hour24Clock, zone);
    if (yesterday(ts, zone)) return `Yesterday ${timeHourMinute(ts, hour24Clock, zone)}`;
    return timeDateAndTime(ts, dateFormatString, hour24Clock, zone);
  };
};

function Tag({ children }: { children: string }) {
  return (
    <span className={page.Tag}>
      <Text as="span" size="T200">
        {children}
      </Text>
    </span>
  );
}

/** One invitation: what it is to, who sent it, and the two answers. */
export function InviteRow({
  invitation,
  group,
  answering,
  onAccept,
  onDecline,
}: {
  invitation: Invitation;
  group: InviteGroup;
  answering?: Answering;
  onAccept: () => void;
  onDecline: () => void;
}) {
  const when = useWhen();
  const { roomId, room, senderId, sender } = invitation;
  const name = room.name || room.canonicalAlias || roomId;
  // A name proves nothing: a stranger's address always stands there, and
  // their pictures are not loaded, which would tell that they were seen.
  const stranger = group !== 'known';
  const address = stranger && senderId !== NOBODY ? senderId : undefined;
  const picture = room.isDirect
    ? room.inviter?.avatarUrl ?? roomAvatarMxc(room, true)
    : room.avatarUrl;
  const who = room.isDirect ? address : sender && `From ${sender}`;
  const from = [who, room.latest && when(room.latest.ts)].filter(Boolean).join(' · ');
  const busy = answering?.accept || answering?.decline;

  return (
    <li className={css.Row} data-invite={roomId}>
      <Avatar className={page.Face} aria-hidden>
        <RoomAvatar
          roomId={roomId}
          src={stranger ? undefined : picture}
          person={
            room.isDirect ? { userId: senderId === NOBODY ? undefined : senderId, name } : undefined
          }
          alt=""
          renderFallback={() => (
            <Text as="span" size="H6">
              {nameInitials(name)}
            </Text>
          )}
        />
      </Avatar>
      <div className={css.RowText}>
        <div className={css.RowTitle}>
          <span className={css.RowName} title={name}>
            {name}
          </span>
          {room.isDirect && <Tag>Direct message</Tag>}
          {room.isSpace && <Tag>Space</Tag>}
          {room.encrypted && <Tag>Encrypted</Tag>}
        </div>
        {from && (
          <Text as="span" size="T300" title={senderId === NOBODY ? undefined : senderId}>
            {from}
          </Text>
        )}
        {address && !room.isDirect && (
          <Text as="span" size="T200" className={css.Quiet}>
            {address}
          </Text>
        )}
        {room.inviteReason && (
          <Text as="span" size="T300" className={css.Quote}>
            {room.inviteReason}
          </Text>
        )}
        {room.topic && <Topic topic={room.topic} of={name} lines={1} />}
        {answering?.problem !== undefined && (
          <Text as="span" size="T200" className={page.Problem} role="alert">
            {answering.problem}
          </Text>
        )}
      </div>
      <div className={css.RowActs} {...ACT}>
        <Act
          busy={answering?.decline}
          disabled={busy}
          label={`Decline: ${name}`}
          onClick={onDecline}
        >
          Decline
        </Act>
        <Act
          tone={group === 'spam' ? 'Secondary' : 'Primary'}
          busy={answering?.accept}
          disabled={busy}
          label={`Accept: ${name}`}
          onClick={onAccept}
        >
          Accept
        </Act>
      </div>
    </li>
  );
}
