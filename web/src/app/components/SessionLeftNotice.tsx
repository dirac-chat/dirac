import React, { useEffect, useState } from 'react';
import { FocusTrap } from 'focus-trap-react';
import { Box, Button, Dialog, Header, Overlay, OverlayBackdrop, Text, config } from 'folds';
import { OverlayCenter } from './OverlayCenter';
import { stopPropagation } from '../utils/keyboard';
import { onSessionLeft } from '../utils/accountRemoval';
import { SessionLeft, sessionLeftText, sessionLeftTitle } from '../utils/sessionLeft';

/**
 * Says so when the homeserver did not take the end of a removed account's
 * session: the account is gone from this device, but the homeserver may
 * still list the device until the backend gets through to it. Also tells of
 * an account the user deleted, once it is gone from this device. A small
 * dialog, the size of the one that deleted it, on every screen.
 */
export function SessionLeftNotice() {
  const [left, setLeft] = useState<SessionLeft[]>([]);
  useEffect(() => onSessionLeft((one) => setLeft((all) => [...all, one])), []);

  const [current] = left;
  if (!current) return null;
  const close = () => setLeft((all) => all.slice(1));
  const title = sessionLeftTitle(current);
  return (
    <Overlay open backdrop={<OverlayBackdrop />}>
      <OverlayCenter>
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            clickOutsideDeactivates: true,
            onDeactivate: close,
            escapeDeactivates: stopPropagation,
          }}
        >
          <Dialog
            tabIndex={-1}
            role="dialog"
            aria-modal
            aria-label={title}
            variant="Surface"
            data-testid="session-left-notice"
          >
            <Header style={{ padding: `0 ${config.space.S400}` }} variant="Surface" size="500">
              <Text size="H4">{title}</Text>
            </Header>
            <Box style={{ padding: config.space.S400, paddingTop: 0 }} direction="Column" gap="400">
              <Text size="T300">{sessionLeftText(current)}</Text>
              <Button variant="Primary" onClick={close}>
                <Text size="B400">OK</Text>
              </Button>
            </Box>
          </Dialog>
        </FocusTrap>
      </OverlayCenter>
    </Overlay>
  );
}
