import React, { useCallback, useEffect } from 'react';
import { FocusTrap } from 'focus-trap-react';
import {
  Dialog,
  Overlay,
  OverlayBackdrop,
  Header,
  config,
  Box,
  Text,
  IconButton,
  Icon,
  Icons,
  color,
  Button,
  Spinner,
} from 'folds';
import { OverlayCenter } from '../OverlayCenter';
import { useCommand } from '../../../backend/hooks';
import { BackendError } from '../../../backend/client';
import { AsyncStatus, useAsyncCallback } from '../../hooks/useAsyncCallback';
import { stopPropagation } from '../../utils/keyboard';
import { Drawer } from '../drawer/Drawer';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { mobileOrTablet } from '../../utils/user-agent';

export type LeavePromptProps = {
  roomId: string;
  onDone: () => void;
  onCancel: () => void;
};

export function LeavePrompt({
  kind,
  roomId,
  onDone,
  onCancel,
}: LeavePromptProps & { kind: 'room' | 'space' }) {
  const command = useCommand();
  const title = kind === 'space' ? 'Leave Space' : 'Leave Room';

  const screenSize = useScreenSizeContext();
  const useDrawer = screenSize === ScreenSize.Mobile || mobileOrTablet();

  const [leaveState, leaveRoom] = useAsyncCallback<null, BackendError, []>(
    useCallback(() => command('room.leave', { roomId }), [command, roomId])
  );

  const handleLeave = () => {
    leaveRoom();
  };

  useEffect(() => {
    if (leaveState.status === AsyncStatus.Success) {
      onDone();
    }
  }, [leaveState, onDone]);

  const content = (
    <>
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
        <IconButton size="300" onClick={onCancel} radii="300" aria-label="Close">
          <Icon src={Icons.Cross} />
        </IconButton>
      </Header>
      <Box style={{ padding: config.space.S400 }} direction="Column" gap="400">
        <Box direction="Column" gap="200">
          <Text priority="400">{`Are you sure you want to leave this ${kind}?`}</Text>
          {leaveState.status === AsyncStatus.Error && (
            <Text style={{ color: color.Critical.Main }} size="T300">
              {`Failed to leave ${kind}! ${leaveState.error.message}`}
            </Text>
          )}
        </Box>
        <Button
          type="submit"
          variant="Critical"
          onClick={handleLeave}
          before={
            leaveState.status === AsyncStatus.Loading ? (
              <Spinner fill="Solid" variant="Critical" size="200" />
            ) : undefined
          }
          aria-disabled={
            leaveState.status === AsyncStatus.Loading || leaveState.status === AsyncStatus.Success
          }
        >
          <Text size="B400">
            {leaveState.status === AsyncStatus.Loading ? 'Leaving...' : 'Leave'}
          </Text>
        </Button>
      </Box>
    </>
  );

  if (useDrawer) {
    return (
      <Drawer open requestClose={onCancel} scope={`leave-${kind}`} label={title}>
        {content}
      </Drawer>
    );
  }

  return (
    <Overlay open backdrop={<OverlayBackdrop />}>
      <OverlayCenter>
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            onDeactivate: onCancel,
            clickOutsideDeactivates: true,
            escapeDeactivates: stopPropagation,
          }}
        >
          <Dialog variant="Surface">{content}</Dialog>
        </FocusTrap>
      </OverlayCenter>
    </Overlay>
  );
}

export function LeaveRoomPrompt(props: LeavePromptProps) {
  return <LeavePrompt kind="room" {...props} />;
}
