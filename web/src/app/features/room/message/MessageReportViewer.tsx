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
      description="Your report goes to your homeserver."
      send={send}
      done="Report sent."
      failed={() => 'Couldn’t report the message. Try again.'}
      requestClose={requestClose}
    />
  );
}
