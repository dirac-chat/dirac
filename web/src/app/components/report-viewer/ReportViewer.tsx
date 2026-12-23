import React, { FormEventHandler, useId } from 'react';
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
import { Announced } from '../Announced';
import { AsyncStatus, useAsyncCallback } from '../../hooks/useAsyncCallback';

type ReportViewerProps = {
  title: string;
  description: string;
  /** Sends the report with the reason the user gave. */
  send: (reason: string) => Promise<unknown>;
  /** Shown once the homeserver has taken the report. */
  done: string;
  /** Shown when the report failed: the error says why. */
  failed: (error: unknown) => string;
  requestClose: () => void;
};

/** A report to the homeserver's moderators, with the user's reason. */
export function ReportViewer({
  title,
  description,
  send,
  done,
  failed,
  requestClose,
}: ReportViewerProps) {
  const id = useId();
  const [reportState, report] = useAsyncCallback(send);

  const handleSubmit: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    if (reportState.status === AsyncStatus.Loading || reportState.status === AsyncStatus.Success)
      return;
    const target = evt.target as HTMLFormElement | undefined;
    const reasonInput = target?.reasonInput as HTMLInputElement | undefined;
    const reason = reasonInput && reasonInput.value.trim();
    // A report that failed keeps its reason, to be sent again.
    report(reason || 'No reason provided').then(
      () => {
        if (reasonInput) reasonInput.value = '';
      },
      () => undefined
    );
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
          <Text size="H4">{title}</Text>
        </Box>
        <IconButton size="300" onClick={requestClose} radii="300" aria-label="Close">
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
        <Text priority="400">{description}</Text>
        <Box direction="Column" gap="100">
          <Text as="label" htmlFor={`${id}reason`} size="L400">
            Reason
          </Text>
          <Input id={`${id}reason`} name="reasonInput" variant="Background" required />
          <Announced>
            {reportState.status === AsyncStatus.Error && (
              <Text style={{ color: color.Critical.Main }} size="T300">
                {failed(reportState.error)}
              </Text>
            )}
            {reportState.status === AsyncStatus.Success && (
              <Text style={{ color: color.Success.Main }} size="T300">
                {done}
              </Text>
            )}
          </Announced>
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
