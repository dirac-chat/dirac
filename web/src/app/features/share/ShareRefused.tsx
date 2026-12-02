import React from 'react';
import { FocusTrap } from 'focus-trap-react';
import {
  Box,
  Button,
  Dialog,
  Header,
  Overlay,
  OverlayBackdrop,
  OverlayCenter,
  Text,
  config,
} from 'folds';
import { stopPropagation } from '../../utils/keyboard';

type ShareRefusedProps = {
  onClose: () => void;
};

/**
 * Says why a share opened the app and then did nothing: every file in it was
 * one the app does not read, and it carried no text.
 */
export function ShareRefused({ onClose }: ShareRefusedProps) {
  return (
    <Overlay open backdrop={<OverlayBackdrop />}>
      <OverlayCenter>
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            onDeactivate: onClose,
            clickOutsideDeactivates: true,
            escapeDeactivates: stopPropagation,
          }}
        >
          <Dialog variant="Surface" data-testid="share-refused">
            <Header
              style={{ padding: `0 ${config.space.S200} 0 ${config.space.S400}` }}
              variant="Surface"
              size="500"
            >
              <Box grow="Yes">
                <Text size="H4">Nothing to share</Text>
              </Box>
            </Header>
            <Box style={{ padding: config.space.S400, paddingTop: 0 }} direction="Column" gap="400">
              <Text size="T300">That file cannot be shared into Dirac.</Text>
              <Button variant="Primary" onClick={onClose}>
                <Text size="B400">OK</Text>
              </Button>
            </Box>
          </Dialog>
        </FocusTrap>
      </OverlayCenter>
    </Overlay>
  );
}
