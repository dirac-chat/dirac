import React, { useEffect, useState } from 'react';
import { FocusTrap } from 'focus-trap-react';
import {
  Box,
  Button,
  Dialog,
  Header,
  Icon,
  IconButton,
  Icons,
  Overlay,
  OverlayBackdrop,
  Text,
  color,
  config,
} from 'folds';
import { OverlayCenter } from './OverlayCenter';
import { onBrowserHttpsQuestion, onBrowserTabsFailed, openInBrowser } from '../utils/desktop';
import { systemName } from '../utils/user-agent';
import { stopPropagation } from '../utils/keyboard';

/**
 * What Open in Browser asks the first time on Windows and macOS, from the
 * tray menu as from Settings: those systems ask the user before they trust
 * the certificate HTTPS needs, and this says what that will be about. Both
 * answers open the browser and are kept; closing the question does neither.
 * It also says why the tray menu's Open in Browser opened nothing.
 */
export function BrowserHttpsQuestion() {
  const [asking, setAsking] = useState(false);
  const [failed, setFailed] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(
    () =>
      onBrowserHttpsQuestion(() => {
        setError(undefined);
        setFailed(false);
        setAsking(true);
      }),
    []
  );
  useEffect(
    () =>
      onBrowserTabsFailed((reason) => {
        setError(reason);
        setAsking(false);
        setFailed(true);
      }),
    []
  );

  if (!asking && !failed) return null;

  const close = () => {
    setAsking(false);
    setFailed(false);
  };
  const answer = async (https: boolean) => {
    // Gone before the system asks: its own window takes over.
    close();
    try {
      await openInBrowser(https);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setAsking(true);
    }
  };

  return (
    <Overlay open backdrop={<OverlayBackdrop />}>
      <OverlayCenter>
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            onDeactivate: close,
            clickOutsideDeactivates: true,
            escapeDeactivates: stopPropagation,
          }}
        >
          <Dialog
            variant="Surface"
            data-testid={asking ? 'browser-https-question' : 'browser-tabs-failed'}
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
                <Text size="H4">Open in Browser</Text>
              </Box>
              <IconButton
                size="300"
                onClick={close}
                radii="300"
                aria-label={asking ? 'Cancel' : 'Close'}
              >
                <Icon src={Icons.Cross} />
              </IconButton>
            </Header>
            <Box style={{ padding: config.space.S400 }} direction="Column" gap="400">
              {asking && (
                <Text priority="400">
                  {systemName()} will ask you to trust a certificate that Dirac made for itself on
                  this computer, so that your browser can load pictures and files over a faster
                  HTTPS connection.
                </Text>
              )}
              {error &&
                (asking ? (
                  <Text size="T300" style={{ color: color.Critical.Main }}>
                    {error}
                  </Text>
                ) : (
                  <Text priority="400">{error}</Text>
                ))}
              <Box gap="200" justifyContent="End">
                {asking ? (
                  <>
                    <Button
                      variant="Secondary"
                      fill="Soft"
                      size="400"
                      radii="300"
                      onClick={() => answer(false)}
                    >
                      <Text size="B400">Not Now</Text>
                    </Button>
                    <Button variant="Primary" size="400" radii="300" onClick={() => answer(true)}>
                      <Text size="B400">Continue</Text>
                    </Button>
                  </>
                ) : (
                  <Button variant="Primary" size="400" radii="300" onClick={close}>
                    <Text size="B400">Close</Text>
                  </Button>
                )}
              </Box>
            </Box>
          </Dialog>
        </FocusTrap>
      </OverlayCenter>
    </Overlay>
  );
}
