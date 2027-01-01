import React, { MouseEvent, memo, useCallback, useMemo } from 'react';
import { Icon, Icons, Spinner, Text } from 'folds';
import { ListedNotification } from '../../../../backend/protocol.gen';
import * as page from '../../../features/explore-rooms/explore.css';
import { SearchResultGroup } from '../../../features/message-search/SearchResultGroup';
import type { SearchEvent } from '../../../features/message-search/searchIndex';
import type { FoundMessage } from '../../../features/message-search/searchResults';
import { useRoomSummary } from '../../../hooks/useRooms';
import { useSetting } from '../../../state/preferences';
import { markAsReadFailure } from '../../../utils/markRoomsRead';
import * as css from './inbox.css';

const items = new WeakMap<ListedNotification, FoundMessage>();

/** A row as the shared search results take it: the same one for the same row. */
const itemOf = (row: ListedNotification): FoundMessage => {
  const known = items.get(row);
  if (known) return known;
  const event = { ...(row.event as unknown as SearchEvent), room_id: row.roomId };
  const item: FoundMessage = {
    rank: 0,
    event,
    context: {
      events_before: [],
      events_after: [],
      profile_info: {
        [event.sender]: { displayname: row.senderName, avatar_url: row.senderAvatarUrl },
      },
    },
  };
  items.set(row, item);
  return item;
};

const MESSAGE = '[data-testid="search-result"]';
/** The way to the message itself: what it answers has buttons of its own. */
const OPEN = 'button[data-event-id][title="Open"]';
/** What has a click of its own within a message. */
const OWN_CLICK =
  'a, button, input, label, summary, img, video, audio, [role=button], [data-mx-spoiler]';

const openButtonAt = (target: EventTarget): HTMLElement | null | undefined => {
  if (!(target instanceof Element) || target.closest(OWN_CLICK)) return undefined;
  return target.closest(MESSAGE)?.querySelector<HTMLElement>(OPEN);
};

/** All of a message opens it, but for what has a click of its own and words being marked. */
const openMessage = (evt: MouseEvent) => {
  if (window.getSelection()?.toString()) return;
  openButtonAt(evt.target)?.click();
};

/** The menu that "Open" has is the whole message's. */
const openMenu = (evt: MouseEvent) => {
  const { nativeEvent } = evt;
  const taken = openButtonAt(evt.target)?.dispatchEvent(
    new window.MouseEvent('contextmenu', nativeEvent)
  );
  if (taken === false) evt.preventDefault();
};

type RoomMessagesProps = {
  roomId: string;
  rows: ListedNotification[];
  /** It is being marked as read. */
  marking: boolean;
  /** It could not be. */
  unmarked: boolean;
  onMarkRead: (roomId: string) => void;
  onOpen: (roomId: string, eventId: string, threadRootId?: string) => void;
};

/** A room with what is new in it: a click anywhere on a message opens it there. */
export const RoomMessages = memo(
  ({ roomId, rows, marking, unmarked, onMarkRead, onOpen }: RoomMessagesProps) => {
    const room = useRoomSummary(roomId);
    const [hour24Clock] = useSetting('clock24');
    const [dateFormatString] = useSetting('dateFormat');
    const shown = useMemo(() => rows.map(itemOf), [rows]);
    const roomName = room?.name;

    // The way to a message says whose it is, and where.
    const openLabel = useCallback((sender: string) => `Open: ${sender}, ${roomName}`, [roomName]);

    if (!room) return null;
    return (
      // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions
      <div className={css.Room} onClick={openMessage} onContextMenu={openMenu}>
        <SearchResultGroup
          room={room}
          direct={room.isDirect}
          highlights={[]}
          items={shown}
          narrow
          showReplyContext
          legacyUsernameColor={room.isDirect}
          openLabel={openLabel}
          hour24Clock={hour24Clock}
          dateFormatString={dateFormatString}
          onOpen={onOpen}
          headerAction={
            <div className={css.RoomEnd}>
              {unmarked && (
                <Text as="span" size="T200" className={page.Problem} role="alert">
                  {markAsReadFailure(1, 1)}
                </Text>
              )}
              {(room.unread.activity || marking) && (
                <button
                  type="button"
                  className={css.RoomAct}
                  aria-label={`Mark as read: ${room.name}`}
                  aria-busy={marking || undefined}
                  aria-disabled={marking || undefined}
                  onClick={marking ? undefined : () => onMarkRead(roomId)}
                >
                  {marking ? (
                    <Spinner size="100" variant="Secondary" />
                  ) : (
                    <Icon src={Icons.CheckTwice} size="100" />
                  )}
                  <Text as="span" size="T300">
                    Mark as read
                  </Text>
                </button>
              )}
            </div>
          }
        />
      </div>
    );
  }
);
