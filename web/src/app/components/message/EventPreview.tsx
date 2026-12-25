import React, { MouseEventHandler, createContext, useContext, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Box, Chip, Icon, IconSrc, Icons, Text, toRem } from 'folds';
import { scaleSystemEmoji } from '../../plugins/react-custom-html-parser';
import { useAccount, useCommand, useStreamList, useStreamStatus } from '../../../backend/hooks';
import { EventItem, Focus } from '../../../backend/protocol.gen';
import { memberNameWithId, useMember } from '../../hooks/useMembers';
import { useIgnoredUsers } from '../../hooks/useIgnoredUsers';
import { nameApart } from '../nameApart';
import { KeptPreview, keptPreviewOf } from './eventPreviewText';
import { rawEventQuery } from './rawEventQuery';

/** The events of the timeline previews are shown in, by event ID. */
export const ShownEventsContext = createContext<ReadonlyMap<string, EventItem> | undefined>(
  undefined
);

const PINNED: Focus = { t: 'pinned' };

/**
 * The room's pinned messages as the backend follows them, the same list the
 * list of them shows, and whether it has arrived.
 */
const usePinnedEvents = (roomId: string): [ReadonlyMap<string, EventItem>, boolean] => {
  const account = useAccount();
  const params = useMemo(() => ({ roomId, focus: PINNED, showHidden: false }), [roomId]);
  const items = useStreamList('timeline', params, account);
  const status = useStreamStatus('timeline', params, account);
  const byEventId = useMemo(() => {
    const events = new Map<string, EventItem>();
    items.forEach((item) => {
      if (item.kind === 'event' && item.eventId) events.set(item.eventId, item);
    });
    return events;
  }, [items]);
  return [byEventId, status !== 'loading'];
};

/**
 * An event of a room as the homeserver has it, when no timeline here has
 * it: `undefined` while it loads, `null` on a miss.
 */
const useRawEvent = (roomId: string, eventId: string, wanted: boolean): unknown => {
  const account = useAccount();
  const command = useCommand();
  const { data } = useQuery({
    ...rawEventQuery(account, roomId, eventId, (room, event) =>
      command('event.raw', { roomId: room, eventId: event })
    ),
    enabled: wanted,
  });
  return data;
};

type EventPreviewProps = {
  roomId: string;
  eventId: string;
  /** The event among the room's pinned messages, once they arrived. */
  pinned: EventItem | undefined;
  pinnedArrived: boolean;
  icon?: IconSrc;
  onClick?: MouseEventHandler;
};

/**
 * Compact, clickable one-line preview of another event in the room.
 * Used by timeline state events (pins) to show *which* message they are about.
 */
export function EventPreview({
  roomId,
  eventId,
  pinned,
  pinnedArrived,
  icon,
  onClick,
}: EventPreviewProps) {
  const shown = useContext(ShownEventsContext)?.get(eventId);
  const event = useRawEvent(roomId, eventId, !shown && pinnedArrived && !pinned);
  const [kept, setKept] = useState<KeptPreview>();
  const next = keptPreviewOf(kept, eventId, shown, pinned, event);
  if (next !== kept) setKept(next);
  const { preview } = next;
  // Nothing of someone the account ignores.
  const ignoredUsers = useIgnoredUsers();
  const ignored = !!preview.sender && ignoredUsers.includes(preview.sender);
  const {
    sender: senderId,
    body,
    muted,
  } = ignored ? { sender: undefined, body: 'Message unavailable', muted: true } : preview;
  const member = useMember(roomId, senderId ?? '');
  const sender = senderId ? memberNameWithId(member, senderId) : undefined;

  return (
    <Chip
      as="button"
      type="button"
      variant="SurfaceVariant"
      radii="Pill"
      size="400"
      data-event-id={eventId}
      data-event-preview
      onClick={onClick}
      disabled={!onClick || (!shown && !pinned && event === null)}
      before={<Icon size="50" src={icon ?? Icons.Pin} />}
      style={{ maxWidth: '100%' }}
    >
      <Text size="T200" truncate style={{ maxWidth: toRem(420) }}>
        {sender && <b>{nameApart(sender)}: </b>}
        <bdi>{muted ? <i>{body}</i> : scaleSystemEmoji(body)}</bdi>
      </Text>
    </Chip>
  );
}

type EventPreviewListProps = {
  roomId: string;
  eventIds: string[];
  max?: number;
  icon?: IconSrc;
  onClick?: MouseEventHandler;
};

export function EventPreviewList({
  roomId,
  eventIds,
  max = 3,
  icon,
  onClick,
}: EventPreviewListProps) {
  const [pinned, pinnedArrived] = usePinnedEvents(roomId);
  const listed = eventIds.slice(0, max);
  const hidden = eventIds.length - listed.length;

  if (listed.length === 0) return null;

  return (
    <Box direction="Column" gap="100" alignItems="Start" style={{ marginTop: toRem(2) }}>
      {listed.map((eventId) => (
        <EventPreview
          key={eventId}
          roomId={roomId}
          eventId={eventId}
          pinned={pinned.get(eventId)}
          pinnedArrived={pinnedArrived}
          icon={icon}
          onClick={onClick}
        />
      ))}
      {hidden > 0 && (
        <Text size="T200" priority="300">
          {`and ${hidden} more`}
        </Text>
      )}
    </Box>
  );
}
