import React from 'react';
import classNames from 'classnames';
import { Icon, IconButton, Icons, Text, as } from 'folds';
import { useAccount, useCommand } from '../../../backend/hooks';
import { Faint, NamesInSentence } from '../../components/NamesInSentence';
import { PersonFace } from '../../components/PersonFace';
import { TypingIndicator } from '../../components/typing-indicator';
import { memberNameWithId, useMembersOf } from '../../hooks/useMembers';
import { usePushNotice } from '../../hooks/useNotice';
import { useTypingUsers } from '../../hooks/useTypingUsers';
import * as css from './RoomViewTyping.css';

/** How many of those who type are shown with their picture. */
const FACES = 3;

/** Who is typing in the room, over the end of its timeline. */
export const RoomViewTyping = as<'div', { roomId: string }>(
  ({ as: Element = 'div', roomId, className, ...props }, ref) => {
    const command = useCommand();
    const pushNotice = usePushNotice();
    const account = useAccount();
    const typing = useTypingUsers(roomId).filter((userId) => userId !== account);
    const memberOf = useMembersOf(roomId, typing);

    if (typing.length === 0) return null;

    const dismiss = () => {
      command('room.dropTyping', { roomId }).catch(() =>
        pushNotice('Couldn’t dismiss the typing indicator. Try again.', 'error')
      );
    };

    return (
      <Element className={classNames(css.Place, className)} {...props} ref={ref}>
        <div className={css.Line} data-testid="room-view-typing">
          <TypingIndicator />
          <div className={css.People}>
            <div className={css.Faces}>
              {typing.slice(0, FACES).map((userId) => (
                <PersonFace
                  key={userId}
                  className={css.Face}
                  radii="Pill"
                  userId={userId}
                  member={memberOf(userId)}
                  asked={48}
                />
              ))}
            </div>
            <Text size="T300" truncate className={css.Words}>
              <NamesInSentence
                names={typing.map((userId) => memberNameWithId(memberOf(userId), userId))}
              />
              <Faint>{typing.length === 1 ? ' is typing...' : ' are typing...'}</Faint>
            </Text>
          </div>
          <IconButton
            type="button"
            size="300"
            radii="Pill"
            title="Dismiss typing indicator"
            onClick={dismiss}
          >
            <Icon size="50" src={Icons.Cross} />
          </IconButton>
        </div>
      </Element>
    );
  }
);
