import React from 'react';
import classNames from 'classnames';
import { Text, color } from 'folds';
import { useAccount, useStreamItem } from '../../../backend/hooks';
import { Announced } from '../../components/Announced';
import { LinkedRoomButton } from '../../components/LinkedRoomButton';
import { useLinkedRoom } from '../../hooks/useLinkedRoom';
import { BreakWord, LineClamp3 } from '../../styles/Text.css';
import { tombstoneText } from '../../utils/tombstone';
import { RoomInputPlaceholder } from './RoomInputPlaceholder';
import * as css from './RoomTombstone.css';

/** What the event that closed the room says: anything at all may be in it. */
const useClosingWords = (roomId: string): unknown => {
  const event = useStreamItem('roomState', { roomId, type: 'm.room.tombstone' }, useAccount(), '');
  const content = event?.content;
  return content && typeof content === 'object' && !Array.isArray(content)
    ? content.body
    : undefined;
};

type RoomTombstoneProps = { roomId: string; body?: string; replacementRoomId?: string };

/** Stands in the place of the message box in a room that was replaced, and leads to the next. */
export function RoomTombstone({ roomId, body, replacementRoomId }: RoomTombstoneProps) {
  const words = tombstoneText(body, useClosingWords(roomId));
  const next = useLinkedRoom(roomId, replacementRoomId ?? '');
  return (
    <RoomInputPlaceholder className={css.Replaced} data-testid="room-tombstone">
      <div className={css.Words}>
        <Text size="T400" className={classNames(BreakWord, LineClamp3)} title={words}>
          {words ?? 'This room has been replaced and is no longer active.'}
        </Text>
        <Announced>
          {next.problem !== undefined && (
            <Text size="T200" className={BreakWord} style={{ color: color.Critical.Main }}>
              {next.problem || 'Couldn’t join the new room.'}
            </Text>
          )}
        </Announced>
      </div>
      {replacementRoomId && (
        <LinkedRoomButton
          room={next}
          words={{ join: 'Join New Room', open: 'Open New Room' }}
          wheel={{ size: '100', at: 'before' }}
          size="300"
          radii="300"
          variant={next.joined ? 'Success' : 'Primary'}
          fill="Solid"
        />
      )}
    </RoomInputPlaceholder>
  );
}
