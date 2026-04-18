import React, { useCallback, useEffect, useRef, useState } from 'react';
import FocusTrap from 'focus-trap-react';
import {
  Box,
  Button,
  config,
  Dialog,
  Header,
  Icon,
  IconButton,
  Icons,
  Overlay,
  OverlayBackdrop,
  OverlayCenter,
  Text,
} from 'folds';
import { useDesktopExternalLinks } from '../hooks/useDesktopExternalLinks';
import { ScreenSize, useScreenSizeContext } from '../hooks/useScreenSize';
import { useSetting } from '../state/hooks/settings';
import { settingsAtom } from '../state/settings';
import { isDesktopApp, setExternalUrlConfirmationHandler } from '../utils/desktop';
import { stopPropagation } from '../utils/keyboard';

export function DesktopExternalLinkManager() {
  useDesktopExternalLinks();
  const screenSize = useScreenSizeContext();

  const [confirmExternalLinks, setConfirmExternalLinks] = useSetting(
    settingsAtom,
    'confirmExternalLinks'
  );
  const [pendingUrl, setPendingUrl] = useState<URL>();
  const pendingResolveRef = useRef<((confirmed: boolean) => void) | undefined>(undefined);

  const resolvePending = useCallback((confirmed: boolean) => {
    const resolve = pendingResolveRef.current;
    pendingResolveRef.current = undefined;
    setPendingUrl(undefined);
    resolve?.(confirmed);
  }, []);

  useEffect(
    () => () => {
      pendingResolveRef.current?.(false);
      pendingResolveRef.current = undefined;
    },
    []
  );

  useEffect(() => {
    if (!isDesktopApp() || !confirmExternalLinks) {
      if (pendingResolveRef.current) {
        resolvePending(false);
      }
      return setExternalUrlConfirmationHandler(undefined);
    }

    return setExternalUrlConfirmationHandler(
      (url) =>
        new Promise<boolean>((resolve) => {
          pendingResolveRef.current?.(false);
          pendingResolveRef.current = resolve;
          setPendingUrl(url);
        })
    );
  }, [confirmExternalLinks, resolvePending]);

  const handleCancel = useCallback(() => {
    resolvePending(false);
  }, [resolvePending]);

  const handleOpen = useCallback(() => {
    resolvePending(true);
  }, [resolvePending]);

  const handleOpenAndDisablePrompt = useCallback(() => {
    setConfirmExternalLinks(false);
    resolvePending(true);
  }, [setConfirmExternalLinks, resolvePending]);

  if (!pendingUrl) return null;

  return (
    <Overlay open backdrop={<OverlayBackdrop />}>
      <OverlayCenter>
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            onDeactivate: handleCancel,
            clickOutsideDeactivates: true,
            escapeDeactivates: stopPropagation,
          }}
        >
          <Dialog
            variant="Surface"
            style={{
              width:
                screenSize === ScreenSize.Mobile
                  ? `calc(100vw - ${config.space.S400})`
                  : 'max-content',
              maxWidth:
                screenSize === ScreenSize.Mobile ? `calc(100vw - ${config.space.S400})` : '50vw',
            }}
          >
            <Header
              style={{
                padding: `0 ${config.space.S200} 0 ${config.space.S400}`,
                borderBottomWidth: config.borderWidth.B300,
              }}
              variant="Surface"
              size="500"
            >
              <Box grow="Yes">
                <Text size="H4">Open Link in Browser?</Text>
              </Box>
              <IconButton size="300" onClick={handleCancel} radii="300">
                <Icon src={Icons.Cross} />
              </IconButton>
            </Header>
            <Box direction="Column" gap="400" style={{ padding: config.space.S400 }}>
              <Text size="T300" style={{ whiteSpace: 'nowrap' }}>
                Dirac is about to open this link in your default browser.
              </Text>
              <Box
                direction="Column"
                gap="100"
                style={{
                  maxWidth: '100%',
                  padding: config.space.S300,
                  borderRadius: config.radii.R300,
                  overflowX: 'auto',
                }}
              >
                <Text size="T200" priority="300">
                  Destination
                </Text>
                <Text size="T300" style={{ whiteSpace: 'nowrap', width: 'fit-content' }}>
                  {pendingUrl.toString()}
                </Text>
              </Box>
              <Box gap="200" justifyContent="End" style={{ whiteSpace: 'nowrap' }}>
                <Button
                  size="300"
                  variant="Secondary"
                  fill="Soft"
                  radii="300"
                  onClick={handleCancel}
                >
                  <Text size="B300">Cancel</Text>
                </Button>
                <Button size="300" variant="Primary" radii="300" onClick={handleOpen}>
                  <Text size="B300">Open Link</Text>
                </Button>
                <Button
                  size="300"
                  variant="Primary"
                  fill="Soft"
                  radii="300"
                  onClick={handleOpenAndDisablePrompt}
                >
                  <Text size="B300">Open, Don&apos;t Ask Again</Text>
                </Button>
              </Box>
            </Box>
          </Dialog>
        </FocusTrap>
      </OverlayCenter>
    </Overlay>
  );
}
