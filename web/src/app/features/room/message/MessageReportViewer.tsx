import React, { useCallback } from 'react';
import { useCommand } from '../../../../backend/hooks';
import { ReportViewer } from '../../../components/report-viewer/ReportViewer';

type MessageReportViewerProps = {
  roomId: string;
  eventId: string;
  requestClose: () => void;
};

export function MessageReportViewer({ roomId, eventId, requestClose }: MessageReportViewerProps) {
  const command = useCommand();

  const send = useCallback(
    (reason: string) =>
      command('raw.request', {
        method: 'POST',
        path: `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/report/${encodeURIComponent(
          eventId
        )}`,
        body: { score: reason === 'No reason provided' ? -50 : -100, reason },
      }),
    [command, roomId, eventId]
  );

  return (
    <ReportViewer
      title="Report Message"
      description="Report this message to server, which may then notify the appropriate people to take action."
      send={send}
      done="Message has been reported to server."
      failed={() => 'Failed to report message! Please try again.'}
      requestClose={requestClose}
    />
  );
}
