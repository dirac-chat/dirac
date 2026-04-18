import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Box, Button, config, Text } from 'folds';
import { useDesktopExternalLinks } from '../hooks/useDesktopExternalLinks';
import { useSetting } from '../state/hooks/settings';
import { settingsAtom } from '../state/settings';
import { isDesktopApp, setExternalUrlConfirmationHandler } from '../utils/desktop';
import { Modal500 } from './Modal500';

export function DesktopExternalLinkManager() {
  useDesktopExternalLinks();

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
    <Modal500 requestClose={handleCancel}>
      <Box direction="Column" gap="400" style={{ padding: config.space.S400 }}>
        <Box direction="Column" gap="100">
          <Text size="H4">Open Link in Browser?</Text>
          <Text size="T300">
            Dirac is about to open this link in your default browser.
          </Text>
        </Box>
        <Box
          direction="Column"
          gap="100"
          style={{
            padding: config.space.S300,
            borderRadius: config.radii.R300,
          }}
        >
          <Text size="T200" priority="300">
            Destination
          </Text>
          <Text size="T300" style={{ wordBreak: 'break-all' }}>
            {pendingUrl.toString()}
          </Text>
        </Box>
        <Box gap="200" justifyContent="End" wrap="Wrap">
          <Button size="300" variant="Secondary" fill="Soft" radii="300" onClick={handleCancel}>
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
    </Modal500>
  );
}
