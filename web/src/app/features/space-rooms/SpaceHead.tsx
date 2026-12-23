import React from 'react';
import classNames from 'classnames';
import { Icon, Icons, Text, config } from 'folds';
import { RoomAvatar } from '../../components/room-avatar';
import { nameInitials } from '../../utils/common';
import { Act } from '../preferences/controls';
import { Topic } from '../../components/topic';
import { Entry, accessWords } from './view';
import * as css from './page.css';

/** What the space is, who can join it, and who is in it. */
export function SpaceHead({
  space,
  phone,
  arranging,
  onMembers,
  onInvite,
}: {
  space: Entry;
  phone: boolean;
  arranging: boolean;
  onMembers: () => void;
  /** Absent without the right to. */
  onInvite?: () => void;
}) {
  const { roomId, name, topic, picture, members = 0, joinRule } = space;
  const access = accessWords(joinRule);
  return (
    <div className={css.Head} data-arranging={arranging}>
      <div className={css.HeadPicture} aria-hidden>
        <RoomAvatar
          roomId={roomId}
          src={picture}
          alt=""
          renderFallback={() => <Text size="H3">{nameInitials(name)}</Text>}
        />
      </div>
      <Text
        as="h2"
        size="H3"
        className={css.HeadName}
        style={{ fontWeight: config.fontWeight.W600 }}
      >
        {name}
      </Text>
      {topic && <Topic className={css.HeadTopic} topic={topic} of={name} lines={2} />}
      <div className={css.HeadFacts} data-phone={phone}>
        <button type="button" className={css.Fact} onClick={onMembers}>
          <Icon src={Icons.User} size="100" />
          <Text as="span" size="T200">
            {members.toLocaleString()} {members === 1 ? 'member' : 'members'}
          </Text>
        </button>
        {access && (
          <span className={css.Fact}>
            <Icon src={joinRule === 'public' ? Icons.Globe : Icons.Lock} size="100" />
            <Text as="span" size="T200">
              {access}
            </Text>
          </span>
        )}
      </div>
      {onInvite && (
        <div className={classNames(css.HeadInvite, css.Reach)}>
          <Act tone="Primary" icon={Icons.UserPlus} onClick={onInvite}>
            Invite people
          </Act>
        </div>
      )}
    </div>
  );
}
