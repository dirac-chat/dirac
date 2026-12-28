import React, { ReactNode, memo, useMemo } from 'react';
import { Avatar, Box, Header, Text, toRem } from 'folds';
import type { RoomSummary, SearchFilter } from '../../../backend/protocol.gen';
import { RoomAvatar, RoomIcon } from '../../components/room-avatar';
import { useMediaUrl } from '../../hooks/useMediaClient';
import { useSenderLook } from '../../hooks/usePowerTags';
import { useRoomDetails } from '../../hooks/useRoomDetails';
import { chatPerson, roomAvatarMxc } from '../../state/rooms';
import type { DebugContext } from './OpenResult';
import { ResultRow } from './ResultRow';
import type { ResultItem } from './useMessageSearch';
import { useMessageLook } from './useMessageLook';
import { profilesOf, useSenders } from './useSenders';

const COMPACT_PICTURE = { width: toRem(18), height: toRem(18) };

/** The room whose results follow. */
function GroupHead({
  room,
  direct,
  compact,
  action,
}: {
  room: RoomSummary;
  direct: boolean;
  compact: boolean;
  action?: ReactNode;
}) {
  const mediaUrl = useMediaUrl();
  return (
    <Header size="300" style={compact ? { minHeight: 0 } : undefined}>
      <Box gap="200" grow="Yes" alignItems="Center" style={{ minWidth: 0 }}>
        <Avatar size="200" radii="300" style={compact ? COMPACT_PICTURE : undefined}>
          <RoomAvatar
            roomId={room.roomId}
            src={mediaUrl(roomAvatarMxc(room, direct), 96)}
            alt={room.name}
            person={chatPerson(room, direct)}
            renderFallback={() => (
              <RoomIcon
                size="50"
                filled
                roomType={room.roomType}
                joinRule={room.joinRule ?? 'restricted'}
              />
            )}
          />
        </Avatar>
        <Text size={compact ? 'L400' : 'H4'} priority={compact ? '300' : undefined} truncate>
          {room.name}
        </Text>
      </Box>
      {action && (
        <Box shrink="No" alignItems="Center">
          {action}
        </Box>
      )}
    </Header>
  );
}

type SearchResultGroupProps = {
  room: RoomSummary;
  direct: boolean;
  /** All of this room. */
  items: ResultItem[];
  /** The words to mark. */
  highlights: string[];
  onOpen: (roomId: string, eventId: string, threadRootId?: string) => void;
  /** What was searched, for a copy for developers. */
  searchTerm?: string;
  debugFilter?: SearchFilter;
  /** At the end of the room's line. */
  headerAction?: ReactNode;
  compactHeader?: boolean;
  /** Beside something else, with little room. */
  narrow?: boolean;
  /** Says what a message answers. */
  showReplyContext?: boolean;
  /** Everybody in a color of their own, as in direct chats. */
  legacyUsernameColor?: boolean;
  /** Names the way to a message by who wrote it. */
  openLabel?: (sender: string) => string;
  hour24Clock: boolean;
  dateFormatString: string;
};

/**
 * Messages of one room under its name. Drawn again only when it is given
 * something else: a long list has many, and most stay as they are.
 */
export const SearchResultGroup = memo(
  ({
    room,
    direct,
    items,
    highlights,
    onOpen,
    searchTerm,
    debugFilter,
    headerAction,
    compactHeader = false,
    narrow = false,
    showReplyContext = false,
    legacyUsernameColor = false,
    openLabel,
    hour24Clock,
    dateFormatString,
  }: SearchResultGroupProps) => {
    const { roomId, name: roomName } = room;
    const profiles = useMemo(() => profilesOf(items), [items]);
    const { memberOf, shared } = useSenders(roomId, items, profiles);
    const senderLook = useSenderLook(roomId, useRoomDetails(roomId), legacyUsernameColor);
    const look = useMessageLook(room, highlights, profiles);
    const debug = useMemo<DebugContext>(
      () => ({ roomId, roomName, highlights, searchTerm, debugFilter }),
      [roomId, roomName, highlights, searchTerm, debugFilter]
    );

    return (
      <Box direction="Column" gap="200" data-testid="search-result-group" data-room-id={roomId}>
        <GroupHead room={room} direct={direct} compact={compactHeader} action={headerAction} />
        <Box direction="Column" gap="100">
          {items.map((item) => {
            const userId = item.event.sender;
            return (
              <ResultRow
                key={item.event.event_id}
                item={item}
                member={memberOf(userId)}
                profile={profiles.get(userId)}
                nameShared={shared(userId)}
                senderLook={senderLook}
                look={look}
                debug={debug}
                narrow={narrow}
                quotes={showReplyContext}
                hour24Clock={hour24Clock}
                dateFormatString={dateFormatString}
                openLabel={openLabel}
                onOpen={onOpen}
              />
            );
          })}
        </Box>
      </Box>
    );
  }
);
