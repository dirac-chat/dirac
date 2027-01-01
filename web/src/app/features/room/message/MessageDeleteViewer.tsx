import React, { useCallback } from 'react';
import { useAccount, useCommand, useStreamList } from '../../../../backend/hooks';
import type { EventItem, Focus } from '../../../../backend/protocol.gen';
import { ReasonForm } from '../../../components/reason-form/ReasonForm';
import { MeantPresses } from '../../../hooks/useMeantPress';
import { sameMessage } from './messageViewer';

export type MessageDeleteViewerProps = {
  roomId: string;
  focus: Focus;
  showHidden: boolean;
  /** The message as it was when the window was opened. */
  item: EventItem;
  requestClose: () => void;
};

export function MessageDeleteViewer({
  roomId,
  focus,
  showHidden,
  item,
  requestClose,
}: MessageDeleteViewerProps) {
  const command = useCommand();
  const messages = useStreamList('timeline', { roomId, focus, showHidden }, useAccount());
  // A backend that started anew gives the message another ID.
  const itemId = (sameMessage(messages, item) ?? item).id;

  const redact = useCallback(
    (reason: string) =>
      command('timeline.redact', {
        roomId,
        focus,
        showHidden,
        itemId,
        ...(reason ? { reason } : undefined),
      }),
    [command, roomId, focus, showHidden, itemId]
  );

  return (
    <ReasonForm
      title="Delete Message"
      description="You can’t undo this."
      optional
      action="Delete"
      running="Deleting..."
      send={redact}
      onSent={requestClose}
      failed={() => 'Couldn’t delete the message. Try again.'}
      requestClose={requestClose}
      aroundButton={(button) => <MeantPresses opens>{button}</MeantPresses>}
    />
  );
}
