import React from 'react';
import { Chip, Icon, Icons, Text } from 'folds';
import type { EventSummary, ThreadSummary } from '../../../../backend/protocol.gen';
import { nameInWords } from '../../../utils/nameInWords';
import { getEventDisplayBody } from '../../../utils/room';
import type { TimelineRowContext } from './rowContext';
import { fieldsOf } from './rowFacts';
import * as css from './timelineParts.css';

/** What a reply says, where that can be told in words. */
const wordsOf = ({ body }: EventSummary): string | undefined =>
  'content' in body && 'eventType' in body
    ? getEventDisplayBody(body.eventType, fieldsOf(body.content))
    : undefined;

type ThreadChipProps = {
  eventId: string;
  summary: ThreadSummary;
  sayName: TimelineRowContext['sayName'];
  onOpen: (eventId: string) => void;
};

/** Below a message that started a thread: how many answered, and what the newest of them says. */
export function ThreadChip({ eventId, summary, sayName, onOpen }: ThreadChipProps) {
  const { count } = summary;
  const newest = summary.latest.t === 'ready' ? summary.latest.event : undefined;
  const words = newest && wordsOf(newest);
  return (
    <Chip
      className={css.ThreadChip}
      variant="SurfaceVariant"
      size="400"
      radii="300"
      before={<Icon size="50" src={Icons.Thread} />}
      data-thread-root={eventId}
      onClick={() => onOpen(eventId)}
    >
      <Text as="span" size="T200" className={css.ThreadCount}>
        <b>{count === 1 ? '1 reply' : `${count} replies`}</b>
      </Text>
      {newest && words && (
        <Text as="span" size="T200" priority="300" truncate>
          {`${nameInWords(sayName(newest.sender, newest.senderProfile))}: ${words}`}
        </Text>
      )}
    </Chip>
  );
}
