import React, { FormEventHandler, useCallback } from 'react';
import {
  Box,
  Button,
  Header,
  Icon,
  IconButton,
  Icons,
  Input,
  Spinner,
  Text,
  color,
  config,
} from 'folds';
import { useCommand } from '../../../../backend/hooks';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';

type MessageReportViewerProps = {
  roomId: string;
  eventId: string;
  requestClose: () => void;
};

export function MessageReportViewer({ roomId, eventId, requestClose }: MessageReportViewerProps) {
  const command = useCommand();

  const [reportState, reportMessage] = useAsyncCallback(
    useCallback(
      (score: number, reason: string) =>
        command('raw.request', {
          method: 'POST',
          path: `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/report/${encodeURIComponent(
            eventId
          )}`,
          body: { score, reason },
        }),
      [command, roomId, eventId]
    )
  );

  const handleSubmit: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    if (reportState.status === AsyncStatus.Loading || reportState.status === AsyncStatus.Success)
      return;
    const target = evt.target as HTMLFormElement | undefined;
    const reasonInput = target?.reasonInput as HTMLInputElement | undefined;
    const reason = reasonInput && reasonInput.value.trim();
    if (reasonInput) reasonInput.value = '';
    reportMessage(reason ? -100 : -50, reason || 'No reason provided').catch(() => undefined);
  };

  return (
    <Box direction="Column">
      <Header
        style={{
          padding: `0 ${config.space.S200} 0 ${config.space.S400}`,
          borderBottomWidth: config.borderWidth.B300,
        }}
        variant="Surface"
        size="500"
      >
        <Box grow="Yes">
          <Text size="H4">Report Message</Text>
        </Box>
        <IconButton size="300" onClick={requestClose} radii="300">
          <Icon src={Icons.Cross} />
        </IconButton>
      </Header>
      <Box
        as="form"
        onSubmit={handleSubmit}
        style={{ padding: config.space.S400 }}
        direction="Column"
        gap="400"
      >
        <Text priority="400">
          Report this message to server, which may then notify the appropriate people to take
          action.
        </Text>
        <Box direction="Column" gap="100">
          <Text size="L400">Reason</Text>
          <Input name="reasonInput" variant="Background" required />
          {reportState.status === AsyncStatus.Error && (
            <Text style={{ color: color.Critical.Main }} size="T300">
              Failed to report message! Please try again.
            </Text>
          )}
          {reportState.status === AsyncStatus.Success && (
            <Text style={{ color: color.Success.Main }} size="T300">
              Message has been reported to server.
            </Text>
          )}
        </Box>
        <Button
          type="submit"
          variant="Critical"
          before={
            reportState.status === AsyncStatus.Loading ? (
              <Spinner fill="Solid" variant="Critical" size="200" />
            ) : undefined
          }
          aria-disabled={
            reportState.status === AsyncStatus.Loading || reportState.status === AsyncStatus.Success
          }
        >
          <Text size="B400">
            {reportState.status === AsyncStatus.Loading ? 'Reporting...' : 'Report'}
          </Text>
        </Button>
      </Box>
    </Box>
  );
}
