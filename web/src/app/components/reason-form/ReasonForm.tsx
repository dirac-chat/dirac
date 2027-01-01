import React, { FormEvent, MouseEvent, ReactNode, useEffect, useId, useState } from 'react';
import { Box, Button, Header, Icon, IconButton, Icons, Input, Spinner, Text, color } from 'folds';
import { AsyncStatus, useAsyncCallback } from '../../hooks/useAsyncCallback';
import { Announced } from '../Announced';
import * as css from './ReasonForm.css';

type ReasonFormProps = {
  title: string;
  description: string;
  /** Without it the browser asks for a reason before anything is sent. */
  optional?: boolean;
  /** What the button says, and what it says while it runs. */
  action: string;
  running: string;
  /** Gets the reason without the spaces around it. */
  send: (reason: string) => Promise<unknown>;
  /** Called once it went well, unless the form is gone by then. */
  onSent?: () => void;
  /** Shown once it went well, for a form that stays. */
  done?: string;
  /** Shown after a failure. */
  failed: (error: unknown) => string;
  requestClose: () => void;
  /** Puts something around the button. */
  aroundButton?: (button: ReactNode) => ReactNode;
};

/** A window that asks for a reason and does something with it, once. */
export function ReasonForm({
  title,
  description,
  optional = false,
  action,
  running,
  send,
  onSent,
  done,
  failed,
  requestClose,
  aroundButton = (button) => button,
}: ReasonFormProps) {
  const fieldId = useId();
  const [reason, setReason] = useState('');
  const [state, run] = useAsyncCallback(send);
  const isRunning = state.status === AsyncStatus.Loading;
  const isSent = state.status === AsyncStatus.Success;
  const isOver = isRunning || isSent;

  // The state stops with the form: one that was closed meanwhile says nothing here.
  useEffect(() => {
    if (!isSent) return;
    // One that goes keeps its words until it is gone.
    if (done) setReason('');
    onSent?.();
    // Once for each time it went well, whatever else changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isSent]);

  const handleSubmit = (evt: FormEvent) => {
    evt.preventDefault();
    run(reason.trim());
  };
  // Enter in the field presses the button, too. It is not switched off, to keep the focus.
  const handlePress = (evt: MouseEvent) => {
    if (isOver) evt.preventDefault();
  };

  return (
    <Box as="form" direction="Column" onSubmit={handleSubmit}>
      <Header as="div" className={css.Head} size="500">
        <Text as="span" size="H4" truncate>
          {title}
        </Text>
        <IconButton
          type="button"
          size="300"
          radii="300"
          fill="None"
          onClick={requestClose}
          aria-label="Close"
        >
          <Icon src={Icons.Cross} />
        </IconButton>
      </Header>
      <Box className={css.Body} direction="Column" gap="400">
        <Text priority="400">{description}</Text>
        <Box direction="Column" gap="100">
          <Text as="label" size="L400" htmlFor={fieldId}>
            Reason
            {optional && (
              <Text as="span" size="T200">
                {' (optional)'}
              </Text>
            )}
          </Text>
          <Input
            id={fieldId}
            name="reason"
            variant="Background"
            required={!optional}
            value={reason}
            onChange={(evt) => setReason(evt.currentTarget.value)}
          />
          <Announced>
            {state.status === AsyncStatus.Error && (
              <Text size="T300" style={{ color: color.Critical.Main }}>
                {failed(state.error)}
              </Text>
            )}
            {isSent && done && (
              <Text size="T300" style={{ color: color.Success.Main }}>
                {done}
              </Text>
            )}
          </Announced>
        </Box>
        {aroundButton(
          <Button
            type="submit"
            variant="Critical"
            aria-disabled={isOver}
            onClick={handlePress}
            before={isRunning && <Spinner variant="Critical" fill="Solid" size="200" />}
          >
            <Text as="span" size="B400">
              {isRunning ? running : action}
            </Text>
          </Button>
        )}
      </Box>
    </Box>
  );
}
