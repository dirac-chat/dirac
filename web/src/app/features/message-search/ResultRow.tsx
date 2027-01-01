import React, { memo } from 'react';
import { Avatar, Box, Icon, Icons, Text, config } from 'folds';
import type { Member } from '../../../backend/protocol.gen';
import { AvatarBase, ModernLayout, Time, Username, UsernameBold } from '../../components/message';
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
import { OpenMessage, quotedBy } from './resultTarget';
import type { ResultItem, SearchProfile } from './useMessageSearch';

type ResultRowProps = {
  item: ResultItem;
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
export const ResultRow = memo(
  ({
    item,
    member,
    profile,
    nameShared,
    senderLook,
    look,
    debug,
    narrow,
    quotes,
    hour24Clock,
    dateFormatString,
    openLabel,
    onOpen,
  }: ResultRowProps) => {
    const { event, indexed } = item;
    const { roomId } = debug;
    const userId = event.sender;
    // As their name: the member list hears of a change, the search's answer does
    // not. Of somebody who left, the answer still has the picture.
    const avatarUrl = member?.membership === 'joined' ? member.avatarUrl : profile?.avatar_url;
    const name = senderNameOf(member, { userId, displayName: profile?.displayname }, userId);
    const roomLook = senderLook(userId);
    const nameColor = useMemberNameColor(
      roomId,
      userId,
      roomLook,
      { avatarUrl },
      event.origin_server_ts
    );
    const mediaUrl = useMediaUrl();
    const quote = quotes ? quotedBy(event) : undefined;

    return (
      <SequenceCard
        variant="SurfaceVariant"
        direction="Column"
        style={{ padding: narrow ? config.space.S300 : config.space.S400 }}
        data-testid="search-result"
        data-event-id={event.event_id}
      >
        <ModernLayout
          before={
            <AvatarBase>
              <Avatar size="300">
                <UserAvatar
                  userId={userId}
                  src={mediaUrl(avatarUrl, 48)}
                  alt={name}
                  renderFallback={() => <Icon size="200" src={Icons.User} filled />}
                />
              </Avatar>
            </AvatarBase>
          }
        >
          <Box gap="300" justifyContent="SpaceBetween" alignItems="Center" grow="Yes">
            <Box
              gap="200"
              alignItems="Baseline"
              {...(nameShared ? { wrap: 'Wrap', style: { minWidth: 0, rowGap: 0 } } : {})}
            >
              <Box alignItems="Center" gap="200">
                <Username style={{ color: nameColor }}>
                  <Text as="span" truncate>
                    <UsernameBold>{name}</UsernameBold>
                  </Text>
                </Username>
                {roomLook.tagIcon && (
                  <PowerIcon size="100" iconSrc={roomLook.tagIcon} name={roomLook.tagName} />
                )}
              </Box>
              {nameShared && <IdBeside userId={userId} />}
              <Time
                ts={event.origin_server_ts}
                hour24Clock={hour24Clock}
                dateFormatString={dateFormatString}
              />
            </Box>
            <Box shrink="No" gap="200" alignItems="Center">
              <OpenResult
                item={item}
                debug={debug}
                narrow={narrow}
                label={openLabel?.(nameWithId(name, userId, nameShared))}
                onOpen={onOpen}
              />
            </Box>
          </Box>
          {quote && (
            <ResultQuote
              roomId={roomId}
              eventId={quote.eventId}
              threadRootId={quote.threadRootId}
              senderLook={senderLook}
              onOpen={onOpen}
            />
          )}
          <MediaShownForProvider roomId={roomId} eventId={event.event_id}>
            <ResultMessage event={event} look={look} senderName={name} nameShared={nameShared} />
          </MediaShownForProvider>
          {indexed && indexed.reactions.length > 0 && (
            <ResultReactions reactions={indexed.reactions} />
          )}
        </ModernLayout>
      </SequenceCard>
    );
  }
);
