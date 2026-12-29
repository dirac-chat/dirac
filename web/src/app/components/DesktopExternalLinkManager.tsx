import React, { useCallback, useEffect, useRef, useState } from 'react';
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
  Text,
} from 'folds';
import { OverlayCenter } from './OverlayCenter';
import { DialogTrap } from './DialogTrap';
import { useDesktopExternalLinks } from '../hooks/useDesktopExternalLinks';
import { useElementSizeObserver } from '../hooks/useElementSizeObserver';
import { ScreenSize, useScreenSizeContext } from '../hooks/useScreenSize';
import { useRoomScale } from '../hooks/useRoomScale';
import { useSetting } from '../state/preferences';
import { setExternalUrlConfirmationHandler } from '../utils/desktop';
import { appAnswers } from '../host/ways';
import { DIALOG_START } from '../utils/dialogFocus';

const COMPACT_DIALOG_BREAKPOINT = 520;

export function DesktopExternalLinkManager() {
  useDesktopExternalLinks();
  const screenSize = useScreenSizeContext();
  const [measuredWidth, setMeasuredWidth] = useState(document.body.clientWidth);
  const viewportWidth = measuredWidth / useRoomScale();

  const [confirmExternalLinks, setConfirmExternalLinks] = useSetting('askBeforeLinks');
  // `other`: asked because the link reads as another address.
  const [pending, setPending] = useState<{ url: URL; other: boolean }>();
  const pendingResolveRef = useRef<((confirmed: boolean) => void) | undefined>(undefined);

  const resolvePending = useCallback((confirmed: boolean) => {
    const resolve = pendingResolveRef.current;
    pendingResolveRef.current = undefined;
    setPending(undefined);
    resolve?.(confirmed);
  }, []);

  useEffect(
    () => () => {
      pendingResolveRef.current?.(false);
      pendingResolveRef.current = undefined;
    },
    []
  );

  useElementSizeObserver(
    useCallback(() => document.body, []),
    useCallback((width) => setMeasuredWidth(width), [])
  );

  useEffect(() => {
    // The app's setting: its window and its browser tabs ask alike.
    const everyLink = appAnswers() && confirmExternalLinks;
    if (!everyLink && pendingResolveRef.current) {
      resolvePending(false);
    }

    return setExternalUrlConfirmationHandler(
      (url, other) =>
        new Promise<boolean>((resolve) => {
          pendingResolveRef.current?.(false);
          pendingResolveRef.current = resolve;
          setPending({ url, other });
        }),
      everyLink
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

  const compactLayout =
    screenSize === ScreenSize.Mobile && viewportWidth <= COMPACT_DIALOG_BREAKPOINT;

  if (!pending) return null;

  return (
    <Overlay open backdrop={<OverlayBackdrop />}>
      <OverlayCenter>
        <DialogTrap requestClose={handleCancel}>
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
                <Text size="H4">{pending.other ? 'Open Link?' : 'Open Link in Browser?'}</Text>
              </Box>
              <IconButton size="300" onClick={handleCancel} radii="300" aria-label="Close">
                <Icon src={Icons.Cross} />
              </IconButton>
            </Header>
            <Box direction="Column" gap="400" style={{ padding: config.space.S400 }}>
              <Text size="T300" style={{ whiteSpace: compactLayout ? 'normal' : 'nowrap' }}>
                {pending.other
                  ? 'The displayed address doesn’t match the link’s destination.'
                  : 'Dirac is about to open this link in your default browser.'}
              </Text>
              <Box
                direction="Column"
                gap="100"
                style={{
                  maxWidth: '100%',
                  padding: config.space.S300,
                  borderRadius: config.radii.R300,
                }}
              >
                <Text size="T200" priority="300">
                  Destination
                </Text>
                <Text size="T300" style={{ whiteSpace: 'normal', overflowWrap: 'anywhere' }}>
                  {pending.url.toString()}
                </Text>
              </Box>
              <Box
                direction={compactLayout ? 'Column' : 'Row'}
                gap="200"
                justifyContent="End"
                style={{ whiteSpace: compactLayout ? 'normal' : 'nowrap' }}
              >
                <Button
                  size="300"
                  variant="Secondary"
                  fill="Soft"
                  radii="300"
                  onClick={handleCancel}
                  style={compactLayout ? { width: '100%' } : undefined}
                >
                  <Text size="B300" style={compactLayout ? { whiteSpace: 'normal' } : undefined}>
                    Cancel
                  </Text>
                </Button>
                <Button
                  {...DIALOG_START}
                  size="300"
                  variant="Primary"
                  radii="300"
                  onClick={handleOpen}
                  style={compactLayout ? { width: '100%' } : undefined}
                >
                  <Text size="B300" style={compactLayout ? { whiteSpace: 'normal' } : undefined}>
                    Open Link
                  </Text>
                </Button>
                {!pending.other && (
                  <Button
                    size="300"
                    variant="Primary"
                    fill="Soft"
                    radii="300"
                    onClick={handleOpenAndDisablePrompt}
                    style={compactLayout ? { width: '100%' } : undefined}
                  >
                    <Text size="B300" style={compactLayout ? { whiteSpace: 'normal' } : undefined}>
                      Open, Don&apos;t Ask Again
                    </Text>
                  </Button>
                )}
              </Box>
            </Box>
          </Dialog>
        </DialogTrap>
      </OverlayCenter>
    </Overlay>
  );
}
