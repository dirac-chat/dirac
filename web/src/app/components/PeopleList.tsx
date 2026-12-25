import React from 'react';
import { MenuItem } from 'folds';
import { memberName, useMembersOf } from '../hooks/useMembers';
import { useOpenPersonCard } from '../state/personCard';
import { getMouseEventCords } from '../utils/dom';
import { PersonFace } from './PersonFace';
import { NameOverId } from './user-id';
import * as css from './PeopleList.css';

/** People of a room, one below the other. A press opens the card of one and leaves the list. */
export function PeopleList({ roomId, userIds }: { roomId: string; userIds: readonly string[] }) {
  const memberOf = useMembersOf(roomId, userIds);
  const openCard = useOpenPersonCard();
  return (
    <>
      {userIds.map((userId) => {
        const member = memberOf(userId);
        return (
          <MenuItem
            key={userId}
            className={css.Person}
            size="400"
            radii="400"
            variant="Surface"
            before={<PersonFace userId={userId} member={member} asked={100} />}
            onClick={(evt) =>
              openCard(roomId, userId, getMouseEventCords(evt.nativeEvent), 'Bottom')
            }
          >
            <NameOverId
              name={memberName(member, userId)}
              userId={userId}
              shared={!!member?.nameAmbiguous}
            />
          </MenuItem>
        );
      })}
    </>
  );
}
