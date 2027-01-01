import React, { memo } from 'react';
import classNames from 'classnames';
import { Avatar, Icon, Icons, Text } from 'folds';
import type { Member } from '../../../backend/protocol.gen';
import { Time } from '../../components/message';
import { PowerIcon } from '../../components/power';
import { SequenceCard } from '../../components/sequence-card';
import { UserAvatar } from '../../components/user-avatar';
import { IdBeside } from '../../components/user-id';
import { useMediaUrl } from '../../hooks/useMediaClient';
import { MediaShownForProvider } from '../../hooks/useMediaShownFor';
import { nameWithId, senderNameOf } from '../../hooks/useMembers';
import { useMemberNameColor } from '../../hooks/useNameColor';
import type { SenderLook } from '../../hooks/usePowerTags';
import { DebugContext, OpenResult } from './OpenResult';
import { MessageLook, ResultMessage } from './ResultMessage';
import { ResultQuote } from './ResultQuote';
import { ResultReactions } from './ResultReactions';
import * as css from './ResultRow.css';
import { OpenMessage, quotedBy } from './resultTarget';
import type { FoundMessage } from './searchResults';
import type { SearchProfile } from './useMessageSearch';

/** The size a picture is asked for in, in px. */
const PICTURE = 48;

type ResultRowProps = {
  item: FoundMessage;
  /** Who wrote it, as the room has them now. */
  member?: Member;
  /** Who wrote it, as the search has them. */
  profile?: SearchProfile;
  /** Their name does not tell who they are. */
  nameShared: boolean;
  senderLook: (userId: string) => SenderLook;
  look: MessageLook;
  debug: DebugContext;
  narrow: boolean;
  quotes: boolean;
  hour24Clock: boolean;
  dateFormatString: string;
  openLabel?: (sender: string) => string;
  onOpen: OpenMessage;
};

/** One message found: who wrote it and when, what it says, and the way to it. */
export const ResultRow = memo((props: ResultRowProps) => {
  const { item, member, profile, nameShared, senderLook, look, debug } = props;
  const { narrow, quotes, hour24Clock, dateFormatString, openLabel, onOpen } = props;
  const { event, indexed } = item;
  const { event_id: eventId, sender, origin_server_ts: sentAt } = event;
  const { roomId } = debug;
  const mediaUrl = useMediaUrl();

  const name = senderNameOf(member, { userId: sender, displayName: profile?.displayname }, sender);
  // Of a member it is their own, also where they have none any more.
  const picture = member?.membership === 'joined' ? member.avatarUrl : profile?.avatar_url;
  const role = senderLook(sender);
  const color = useMemberNameColor(roomId, sender, role, { avatarUrl: picture }, sentAt);
  const quoted = quotes ? quotedBy(event) : undefined;

  return (
    <SequenceCard
      variant="SurfaceVariant"
      direction="Column"
      className={narrow ? css.NarrowCard : css.Card}
      data-testid="search-result"
      data-event-id={eventId}
    >
      <div className={css.Result}>
        <Avatar size="300" className={css.Picture}>
          <UserAvatar
            userId={sender}
            src={mediaUrl(picture, PICTURE)}
            alt={name}
            renderFallback={() => <Icon size="200" src={Icons.User} filled />}
          />
        </Avatar>
        <div className={css.Parts}>
          <div className={css.FirstLine}>
            <div className={classNames(css.WhoAndWhen, nameShared && css.Wraps)}>
              <div className={css.NameAndRole}>
                <Text as="span" dir="auto" className={css.Name} style={{ color }} truncate>
                  {name}
                </Text>
                {role.tagIcon && (
                  <PowerIcon size="100" iconSrc={role.tagIcon} name={role.tagName} />
                )}
              </div>
              {nameShared && <IdBeside userId={sender} />}
              <Time ts={sentAt} hour24Clock={hour24Clock} dateFormatString={dateFormatString} />
            </div>
            <div className={css.Open}>
              <OpenResult
                item={item}
                debug={debug}
                narrow={narrow}
                label={openLabel?.(nameWithId(name, sender, nameShared))}
                onOpen={onOpen}
              />
            </div>
          </div>
          {quoted && (
            <ResultQuote
              roomId={roomId}
              eventId={quoted.eventId}
              threadRootId={quoted.threadRootId}
              senderLook={senderLook}
              onOpen={onOpen}
            />
          )}
          <MediaShownForProvider roomId={roomId} eventId={eventId}>
            <ResultMessage event={event} look={look} senderName={name} nameShared={nameShared} />
          </MediaShownForProvider>
          {!!indexed?.reactions.length && <ResultReactions reactions={indexed.reactions} />}
        </div>
      </div>
    </SequenceCard>
  );
});
