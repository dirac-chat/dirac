import React, { MouseEventHandler, useEffect, useState } from 'react';
import { Box, Chip, Icon, IconSrc, Icons, Text, toRem } from 'folds';
import { scaleSystemEmoji } from '../../plugins/react-custom-html-parser';
import { useCommand } from '../../../backend/hooks';
import { memberName, useMember } from '../../hooks/useMembers';
import { previewOfRawEvent } from './eventPreviewText';

/** An event of a room as the homeserver has it, loaded once. */
const useRawEvent = (roomId: string, eventId: string): unknown => {
  const command = useCommand();
  const [event, setEvent] = useState<unknown>(undefined);
  useEffect(() => {
    let current = true;
    setEvent(undefined);
    command('event.raw', { roomId, eventId })
      .then((raw) => {
        if (current) setEvent(raw ?? null);
      })
      .catch(() => {
        if (current) setEvent(null);
      });
    return () => {
      current = false;
    };
  }, [command, roomId, eventId]);
  return event;
};

type EventPreviewProps = {
  roomId: string;
  eventId: string;
  icon?: IconSrc;
  onClick?: MouseEventHandler;
};

/**
 * Compact, clickable one-line preview of another event in the room.
 * Used by timeline state events (pins) to show *which* message they are about.
 */
export function EventPreview({ roomId, eventId, icon, onClick }: EventPreviewProps) {
  const event = useRawEvent(roomId, eventId);
  const { sender: senderId, body, muted } = previewOfRawEvent(event);
  const member = useMember(roomId, senderId ?? '');
  const sender = senderId ? memberName(member, senderId) : undefined;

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
  const shown = eventIds.slice(0, max);
  const hidden = eventIds.length - shown.length;

  if (shown.length === 0) return null;

  return (
    <Box direction="Column" gap="100" alignItems="Start" style={{ marginTop: toRem(2) }}>
      {shown.map((eventId) => (
        <EventPreview
          key={eventId}
          roomId={roomId}
          eventId={eventId}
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
