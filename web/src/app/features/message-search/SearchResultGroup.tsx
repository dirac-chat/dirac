import React, { ReactNode, memo, useMemo } from 'react';
import { Box } from 'folds';
import type { RoomSummary, SearchFilter } from '../../../backend/protocol.gen';
import { useSenderLook } from '../../hooks/usePowerTags';
import { useRoomDetails } from '../../hooks/useRoomDetails';
import type { DebugContext } from './OpenResult';
import { ResultGroupHead } from './ResultGroupHead';
import { ResultRow } from './ResultRow';
import type { OpenMessage } from './resultTarget';
import type { FoundMessage } from './searchResults';
import { useMessageLook } from './useMessageLook';
import { profilesOf, useSenders } from './useSenders';

type SearchResultGroupProps = {
  room: RoomSummary;
  direct: boolean;
  /** All of this room. */
  items: FoundMessage[];
  /** The words to mark. */
  highlights: string[];
  onOpen: OpenMessage;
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
        <ResultGroupHead
          room={room}
          direct={direct}
          compact={compactHeader}
          action={headerAction}
        />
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
