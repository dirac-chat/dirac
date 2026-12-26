import React, { useState } from 'react';
import classNames from 'classnames';
import { Avatar, Button, Text, as, color } from 'folds';
import type { RoomDetails, RoomSummary } from '../../../backend/protocol.gen';
import { useAccount, useStreamItem } from '../../../backend/hooks';
import { InvitePeople } from '../../features/invite-people';
import { useLinkedRoom } from '../../hooks/useLinkedRoom';
import { useMediaUrl } from '../../hooks/useMediaClient';
import { memberNameWithId, useMember } from '../../hooks/useMembers';
import { useOwnPermissions } from '../../hooks/useRoomDetails';
import { useSetting, useTimeZone } from '../../state/preferences';
import { roomAvatarMxc, chatPerson } from '../../state/rooms';
import { BreakWord, OwnDirection } from '../../styles/Text.css';
import { nameInitials } from '../../utils/common';
import { timeDateAndTime } from '../../utils/time';
import { Announced } from '../Announced';
import { LinkedRoomButton } from '../LinkedRoomButton';
import { RoomAvatar } from '../room-avatar';
import * as css from './RoomIntro.css';

/** Who made the room, and when, once that is known. */
function MadeBy({ roomId, creator }: { roomId: string; creator: string }) {
  const member = useMember(roomId, creator);
  const made = useStreamItem('roomState', { roomId, type: 'm.room.create' }, useAccount(), '');
  const [dateFormat] = useSetting('dateFormat');
  const [hour24Clock] = useSetting('clock24');
  const zone = useTimeZone();
  const ts = made?.ts;
  return (
    <Text size="T200" priority="300">
      {'Created by '}
      <b>@{memberNameWithId(member, creator)}</b>
      {ts !== undefined && ` on ${timeDateAndTime(ts, dateFormat, hour24Clock, zone)}`}
    </Text>
  );
}

type RoomIntroProps = { room: RoomSummary; details: RoomDetails; direct: boolean };

/** Stands above the first message of a room: what it is, who made it, and what came before. */
export const RoomIntro = as<'div', RoomIntroProps>(
  ({ as: Element = 'div', room, details, direct, className, ...props }, ref) => {
    const { roomId, name, topic } = room;
    const mediaUrl = useMediaUrl();
    const mayInvite = useOwnPermissions(details).action('invite');
    const old = useLinkedRoom(roomId, details.predecessor ?? '', details.predecessorEventId);
    const [inviting, setInviting] = useState(false);
    const [creator] = details.creators;

    return (
      <Element className={classNames(css.Intro, className)} {...props} ref={ref}>
        <Avatar size="500">
          <RoomAvatar
            roomId={roomId}
            src={mediaUrl(roomAvatarMxc(room, direct))}
            person={chatPerson(room, direct)}
            alt={name}
            renderFallback={() => (
              <Text as="span" size="H2">
                {nameInitials(name)}
              </Text>
            )}
          />
        </Avatar>
        <div className={css.About}>
          <div className={css.Words}>
            <Text
              size="H3"
              priority="500"
              dir="auto"
              className={classNames(OwnDirection, BreakWord)}
            >
              {name}
            </Text>
            <Text
              size="T400"
              priority="400"
              dir="auto"
              className={classNames(OwnDirection, BreakWord)}
            >
              {topic || 'This is the start of the conversation.'}
            </Text>
            {creator && <MadeBy roomId={roomId} creator={creator} />}
          </div>
          <div className={css.Acts}>
            <Button
              type="button"
              size="300"
              radii="300"
              variant="Secondary"
              disabled={!mayInvite}
              onClick={() => setInviting(true)}
            >
              <Text as="span" size="B300">
                Invite Member
              </Text>
            </Button>
            {details.predecessor && (
              <LinkedRoomButton
                room={old}
                words={{ join: 'Join Old Room', open: 'Open Old Room' }}
                wheel={{ size: '50', at: 'after' }}
                size="300"
                radii="300"
                variant={old.joined ? 'Success' : 'Secondary'}
                fill="Soft"
              />
            )}
          </div>
          <Announced>
            {old.problem !== undefined && (
              <Text size="T200" className={BreakWord} style={{ color: color.Critical.Main }}>
                {old.problem || 'Failed to join. Unknown Error.'}
              </Text>
            )}
          </Announced>
        </div>
        {inviting && <InvitePeople roomId={roomId} requestClose={() => setInviting(false)} />}
      </Element>
    );
  }
);
