import React, { useRef } from 'react';
import { Icons, toRem } from 'folds';
import { useAtom } from 'jotai';
import type { RoomSummary } from '../../../backend/protocol.gen';
import { PageHeader } from '../../components/page';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { callChatAtom } from '../../state/callEmbed';
import { isCallRoom } from '../../state/rooms';
import { RoomCallButton } from '../call/RoomCallButton';
import type { BesideState } from './beside';
import { HeaderButton } from './room-header/HeaderButton';
import { RoomMenuButton } from './room-header/RoomMenuButton';
import { BackToRooms, RoomNames, RoomPicture, roomTitle } from './room-header/RoomNames';
import { useSearchPage } from './room-header/useSearchPage';
import { HeaderSearchBar } from './side-search/HeaderSearchBar';
import {
  COMPACT_HEADER_BELOW,
  HEADER_BAR_MIN,
  SEARCH_COLUMN_MAX,
  SEARCH_COLUMN_MIN,
  TIMELINE_MIN,
} from './side-search/sideSearch';
import { useMembersFit } from './useMembersFit';
import * as css from './RoomViewHeader.css';

/** The search bar's width without results below it, in pixels. */
const BAR_WIDTH = 244;
/** How much narrower than the column of results it is, and how far from its end. */
const BAR_KEEPS = 24;
const BAR_END = 4;

const resultsWidth = (width: number) =>
  Math.min(SEARCH_COLUMN_MAX, Math.max(SEARCH_COLUMN_MIN, width - TIMELINE_MIN));

type RoomViewHeaderProps = {
  room: RoomSummary;
  direct: boolean;
  /** The header's own, in pixels of the layout (0: not measured yet). */
  width: number;
  /** The results of a search are below it, beside the timeline. */
  aboveResults: boolean;
  canInvite: boolean;
  canCall: boolean;
  /** The room shows its call. */
  callView?: boolean;
  pinnedEventIds?: string[];
  /** The members are there to see, beside the room or over it. */
  membersOpen: boolean;
  onMembersToggle: () => void;
  /** The pins and mentions, in turns beside the room. */
  beside: BesideState;
};

/**
 * The header across a room and what stands beside it, or across a call beside
 * its chat: what the room is, and what can be opened.
 */
export function RoomViewHeader({
  room,
  direct,
  width,
  aboveResults,
  canInvite,
  canCall,
  callView = false,
  pinnedEventIds,
  membersOpen,
  onMembersToggle,
  beside,
}: RoomViewHeaderProps) {
  const { roomId } = room;
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const [chatOpen, setChatOpen] = useAtom(callChatAtom);
  const openSearch = useSearchPage(room);

  const measured = width > 0;
  const besideResults = width - (aboveResults ? resultsWidth(width) : 0);
  const compact = phone || (measured && besideResults < COMPACT_HEADER_BELOW);
  const bar = !phone && width >= HEADER_BAR_MIN;

  const nameRef = useRef<HTMLDivElement>(null);
  const buttonsRef = useRef<HTMLDivElement>(null);
  const membersFit = useMembersFit(
    nameRef,
    buttonsRef,
    compact,
    `${roomId} ${callView} ${aboveResults} ${bar}`
  );

  const pinCount = pinnedEventIds?.length ?? 0;
  const pins = { open: beside.what === 'pins', toggle: () => beside.toggle('pins') };
  const mentions = { open: beside.what === 'mentions', toggle: () => beside.toggle('mentions') };
  const chatLit = chatOpen && !beside.what;
  const toggleChat = () => {
    // Under the pins or mentions it is open already: it shows once they go.
    if (chatOpen && beside.what) beside.close();
    else setChatOpen(!chatOpen);
  };

  return (
    <PageHeader balance={phone}>
      <div className={css.Row}>
        <div ref={nameRef} className={css.Start}>
          {phone ? <BackToRooms /> : <RoomPicture key={roomId} room={room} direct={direct} />}
          <RoomNames room={room} />
        </div>
        <div className={css.End}>
          <div ref={buttonsRef} className={css.Buttons}>
            {!callView && !isCallRoom(room) && (
              <RoomCallButton roomId={roomId} direct={direct} canCall={canCall} />
            )}
            {callView && (
              <HeaderButton
                icon={Icons.Message}
                label="Chat"
                hint={chatLit ? 'Close Chat' : 'Open Chat'}
                lit={chatLit}
                onPress={toggleChat}
              />
            )}
            {!compact && (
              <>
                <HeaderButton
                  icon={Icons.Pin}
                  label="Pinned messages"
                  hint={pins.open ? 'Hide Pinned Messages' : 'Show Pinned Messages'}
                  lit={pins.open}
                  count={pinCount}
                  onPress={pins.toggle}
                />
                <HeaderButton
                  icon={Icons.MessageUnread}
                  label="Recent mentions"
                  hint={mentions.open ? 'Hide Recent Mentions' : 'Show Recent Mentions'}
                  lit={mentions.open}
                  onPress={mentions.toggle}
                />
              </>
            )}
            {!bar && (
              <HeaderButton
                icon={Icons.MessageSearch}
                label="Search in this room"
                hint={`Search in ${direct ? '@' : '#'}${roomTitle(room)}`}
                onPress={openSearch}
              />
            )}
            {membersFit && (
              <HeaderButton
                icon={Icons.User}
                label="Members"
                hint={membersOpen ? 'Hide Members' : 'Show Members'}
                lit={membersOpen}
                onPress={onMembersToggle}
              />
            )}
            <RoomMenuButton
              room={room}
              canInvite={canInvite}
              beside={
                compact
                  ? {
                      members: membersFit
                        ? undefined
                        : { open: membersOpen, toggle: onMembersToggle },
                      pins: { ...pins, count: pinCount },
                      mentions,
                    }
                  : undefined
              }
            />
          </div>
          {bar && (
            <div
              data-testid="room-header-search"
              className={css.Bar}
              style={{
                width: toRem(aboveResults ? resultsWidth(width) - BAR_KEEPS : BAR_WIDTH),
                marginRight: aboveResults ? toRem(BAR_END) : undefined,
              }}
            >
              <HeaderSearchBar
                key={roomId}
                room={room}
                direct={direct}
                onResults={callView ? () => setChatOpen(false) : undefined}
              />
            </div>
          )}
        </div>
      </div>
    </PageHeader>
  );
}
