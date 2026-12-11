import React, { ReactNode } from 'react';
import { FocusTrap } from 'focus-trap-react';
import { Box, Button, Dialog, Header, Overlay, OverlayBackdrop, Text, config } from 'folds';
import { OverlayCenter } from './OverlayCenter';
import { stopPropagation } from '../utils/keyboard';

type ProxyChoiceProps = {
  title: string;
  /** Why the choice matters, a paragraph each. */
  children: ReactNode;
  inAppLabel: string;
  onBrowser: () => void;
  onInApp: () => void;
  onCancel: () => void;
};

/**
 * Asks where to open a page of the homeserver's when the app goes through a
 * proxy: the system's browser does not use it, a window of the app does.
 */
export function ProxyChoice({
  title,
  children,
  inAppLabel,
  onBrowser,
  onInApp,
  onCancel,
}: ProxyChoiceProps) {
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
          <Dialog variant="Surface" data-testid="sso-proxy-choice">
            <Header
              style={{ padding: `0 ${config.space.S200} 0 ${config.space.S400}` }}
              variant="Surface"
              size="500"
            >
              <Box grow="Yes">
                <Text size="H4">{title}</Text>
              </Box>
            </Header>
            <Box style={{ padding: config.space.S400, paddingTop: 0 }} direction="Column" gap="400">
              {children}
              <Button variant="Primary" onClick={onInApp}>
                <Text size="B400">{inAppLabel}</Text>
              </Button>
              <Button variant="Secondary" fill="Soft" onClick={onBrowser}>
                <Text size="B400">Use My Browser Anyway</Text>
              </Button>
              <Button variant="Secondary" fill="None" onClick={onCancel}>
                <Text size="B400">Cancel</Text>
              </Button>
            </Box>
          </Dialog>
        </FocusTrap>
      </OverlayCenter>
    </Overlay>
  );
}
