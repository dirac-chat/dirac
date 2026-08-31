import React, { MouseEventHandler } from 'react';
import { Room } from 'matrix-js-sdk';
import { Box, Chip, Icon, IconSrc, Icons, Text, toRem } from 'folds';
import { useRoomEvent } from '../../hooks/useRoomEvent';
import { getEventDisplayBody, getMemberDisplayName, trimReplyFromBody } from '../../utils/room';
import { getMxIdLocalPart } from '../../utils/matrix';
import { scaleSystemEmoji } from '../../plugins/react-custom-html-parser';

const getPreviewText = (
  room: Room,
  eventId: string,
  event: ReturnType<typeof useRoomEvent>
): { sender?: string; body: string; muted: boolean } => {
  if (event === undefined) return { body: 'Loading message…', muted: true };
  if (event === null) return { body: 'Message unavailable', muted: true };

  const senderId = event.getSender() ?? undefined;
  const sender = senderId
    ? getMemberDisplayName(room, senderId) ?? getMxIdLocalPart(senderId) ?? senderId
    : undefined;

  if (event.isRedacted()) return { sender, body: 'Message deleted', muted: true };

  const body = getEventDisplayBody(event.getType(), event.getContent<Record<string, unknown>>());
  if (!body) return { sender, body: 'Message', muted: true };

  return { sender, body: trimReplyFromBody(body), muted: false };
};

type EventPreviewProps = {
  room: Room;
  eventId: string;
  icon?: IconSrc;
  onClick?: MouseEventHandler;
};

/**
 * Compact, clickable one-line preview of another event in the room.
 * Used by timeline state events (pins) to show *which* message they are about.
 */
export function EventPreview({ room, eventId, icon, onClick }: EventPreviewProps) {
  const event = useRoomEvent(room, eventId);
  const { sender, body, muted } = getPreviewText(room, eventId, event);

  return (
    <Chip
      as="button"
      type="button"
      variant="SurfaceVariant"
      radii="Pill"
      size="400"
      data-event-id={eventId}
      onClick={onClick}
      disabled={!onClick || event === null}
      before={<Icon size="50" src={icon ?? Icons.Pin} />}
      style={{ maxWidth: '100%' }}
    >
      <Text size="T200" truncate style={{ maxWidth: toRem(420) }}>
        {sender && <b>{`${sender}: `}</b>}
        {muted ? <i>{body}</i> : scaleSystemEmoji(body)}
      </Text>
    </Chip>
  );
}

type EventPreviewListProps = {
  room: Room;
  eventIds: string[];
  max?: number;
  icon?: IconSrc;
  onClick?: MouseEventHandler;
};

export function EventPreviewList({
  room,
  eventIds,
  max = 3,
  icon,
  onClick,
}: EventPreviewListProps) {
  const shown = eventIds.slice(0, max);
  const hidden = eventIds.length - shown.length;

  if (shown.length === 0) return null;

  return (
    <Box direction="Column" gap="100" alignItems="Start" style={{ marginTop: toRem(2) }}>
      {shown.map((eventId) => (
        <EventPreview key={eventId} room={room} eventId={eventId} icon={icon} onClick={onClick} />
      ))}
      {hidden > 0 && (
        <Text size="T200" priority="300">
          {`and ${hidden} more`}
        </Text>
      )}
    </Box>
  );
}
