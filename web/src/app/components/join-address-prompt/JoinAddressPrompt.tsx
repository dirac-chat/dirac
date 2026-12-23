import React, { FormEventHandler, useState, useId } from 'react';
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
  Button,
  Input,
  color,
  Scroll,
} from 'folds';
import { OverlayCenter } from '../OverlayCenter';
import { stopPropagation } from '../../utils/keyboard';
import { isRoomAlias, isRoomId } from '../../utils/matrix';
import { parseMatrixToRoom, parseMatrixToRoomEvent, testMatrixTo } from '../../plugins/matrix-to';
import { tryDecodeURIComponent } from '../../utils/dom';
import { FullScreenView } from '../FullScreenView';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { navigateAfterModalHistory } from '../../hooks/useModalHistoryClose';

type JoinAddressProps = {
  onOpen: (roomIdOrAlias: string, via?: string[], eventId?: string) => void;
  onCancel: () => void;
};
export function JoinAddressPrompt({ onOpen, onCancel }: JoinAddressProps) {
  const id = useId();
  const mobile = useScreenSizeContext() === ScreenSize.Mobile;
  const [invalid, setInvalid] = useState(false);

  const handleSubmit: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    setInvalid(false);

    const target = evt.target as HTMLFormElement | undefined;
    const addressInput = target?.addressInput as HTMLInputElement | undefined;
    const address = addressInput?.value.trim();
    if (!address) return;

    if (isRoomId(address) || isRoomAlias(address)) {
      navigateAfterModalHistory(() => onOpen(address));
      return;
    }

    if (testMatrixTo(address)) {
      const decodedAddress = tryDecodeURIComponent(address);
      const toRoom = parseMatrixToRoom(decodedAddress);
      if (toRoom) {
        navigateAfterModalHistory(() => onOpen(toRoom.roomIdOrAlias, toRoom.viaServers));
        return;
      }

      const toEvent = parseMatrixToRoomEvent(decodedAddress);
      if (toEvent) {
        navigateAfterModalHistory(() =>
          onOpen(toEvent.roomIdOrAlias, toEvent.viaServers, toEvent.eventId)
        );
        return;
      }
    }

    setInvalid(true);
  };

  const content = (
    <Box
      as="form"
      onSubmit={handleSubmit}
      style={{ padding: config.space.S400, paddingTop: mobile ? config.space.S400 : 0 }}
      direction="Column"
      gap="400"
    >
      <Box direction="Column" gap="200">
        <Text priority="400" size="T300">
          Enter public address to join the community. Addresses looks like:
        </Text>
        <Text as="ul" size="T200" priority="300" style={{ paddingLeft: config.space.S400 }}>
          <li>#community:server</li>
          <li>https://matrix.to/#/#community:server</li>
          <li>https://matrix.to/#/!xYzAj?via=server</li>
        </Text>
      </Box>
      <Box direction="Column" gap="100">
        <Text id={`${id}address`} size="L400">
          Address
        </Text>
        <Input
          aria-labelledby={`${id}address`}
          size="500"
          autoFocus={!mobile}
          name="addressInput"
          variant="Background"
          placeholder="#community:server"
          required
        />
        {invalid && (
          <Text size="T200" style={{ color: color.Critical.Main }}>
            <b>Invalid Address</b>
          </Text>
        )}
      </Box>
      <Button type="submit" variant="Primary">
        <Text size="B400">Open</Text>
      </Button>
    </Box>
  );

  if (mobile) {
    return (
      <FullScreenView title="Join with Address" scope="join-address" requestClose={onCancel}>
        <Box grow="Yes">
          <Scroll size="300" hideTrack>
            {content}
          </Scroll>
        </Box>
      </FullScreenView>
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
          <Dialog variant="Surface">
            <Header
              style={{
                padding: `0 ${config.space.S200} 0 ${config.space.S400}`,
              }}
              variant="Surface"
              size="500"
            >
              <Box grow="Yes">
                <Text size="H4">Join with Address</Text>
              </Box>
              <IconButton size="300" onClick={onCancel} radii="300" aria-label="Close">
                <Icon src={Icons.Cross} />
              </IconButton>
            </Header>
            {content}
          </Dialog>
        </FocusTrap>
      </OverlayCenter>
    </Overlay>
  );
}
