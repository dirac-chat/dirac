import React, { useCallback } from 'react';
import {
  Box,
  Button,
  config,
  Header,
  Icon,
  IconButton,
  Icons,
  Modal,
  Overlay,
  OverlayBackdrop,
  OverlayCenter,
  Text,
} from 'folds';
import FocusTrap from 'focus-trap-react';
import { useSetAtom } from 'jotai';
import { pwaInstallAtom } from '../../state/pwaInstall';
import { saveDismissTimestamp, usePWAInstallState } from '../../hooks/usePWAInstall';
import { stopPropagation } from '../../utils/keyboard';

export function PWAInstallPrompt() {
  const state = usePWAInstallState();
  const setPWA = useSetAtom(pwaInstallAtom);

  const dismiss = useCallback(() => {
    saveDismissTimestamp();
    setPWA((prev) => (prev ? { ...prev, visible: false } : undefined));
  }, [setPWA]);

  const handleInstall = useCallback(async () => {
    if (!state?.deferredPrompt) return;
    try {
      const result = await state.deferredPrompt.prompt();
      if (result.outcome === 'accepted') {
        setPWA(undefined);
      } else {
        dismiss();
      }
    } catch {
      dismiss();
    }
  }, [state, setPWA, dismiss]);

  if (!state?.visible) return null;

  return (
    <Overlay open backdrop={<OverlayBackdrop />}>
      <OverlayCenter>
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            clickOutsideDeactivates: true,
            onDeactivate: dismiss,
            escapeDeactivates: stopPropagation,
          }}
        >
          <Modal size="300" flexHeight>
            <Box direction="Column">
              <Header
                size="500"
                style={{
                  padding: config.space.S200,
                  paddingLeft: config.space.S400,
                }}
              >
                <Box grow="Yes" alignItems="Center" gap="200">
                  <Icon src={Icons.Download} size="200" />
                  <Text size="H4">Install Dirac</Text>
                </Box>
                <Box shrink="No">
                  <IconButton size="300" radii="300" onClick={dismiss}>
                    <Icon src={Icons.Cross} />
                  </IconButton>
                </Box>
              </Header>
              <Box
                style={{
                  padding: config.space.S400,
                }}
                direction="Column"
                gap="400"
              >
                <Text size="T300">
                  Add Dirac to your home screen for a faster, app-like experience.
                </Text>
                <Box gap="200" justifyContent="End">
                  <Button
                    variant="Secondary"
                    fill="Soft"
                    size="300"
                    radii="300"
                    onClick={dismiss}
                  >
                    <Text size="B300">Not now</Text>
                  </Button>
                  <Button
                    variant="Primary"
                    size="300"
                    radii="300"
                    onClick={handleInstall}
                    before={<Icon src={Icons.Download} size="100" filled />}
                  >
                    <Text size="B300">Install</Text>
                  </Button>
                </Box>
              </Box>
            </Box>
          </Modal>
        </FocusTrap>
      </OverlayCenter>
    </Overlay>
  );
}
