import React, { useEffect, useId, useRef, useState } from 'react';
import { FocusTrap } from 'focus-trap-react';
import {
  Box,
  Button,
  Chip,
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
import { OverlayCenter } from '../OverlayCenter';
import { copyToClipboard } from '../../utils/dom';
import { stopPropagation } from '../../utils/keyboard';
import { formatErrorDetails, getErrorMessage } from './errorReport';

const reloadApp = () => window.location.reload();

function useCopyDetails(scope: string, error: unknown): [boolean, () => void] {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return undefined;
    const timer = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);
  const copy = () => {
    copyToClipboard(formatErrorDetails(scope, error));
    setCopied(true);
  };
  return [copied, copy];
}

type FallbackProps = {
  /** What broke, as a noun phrase: "Timeline", "Room list", "This page". */
  label: string;
  error: unknown;
  onRetry: () => void;
};

/** Fills a layout region (page content, room list, timeline) in place of what crashed. */
export function PanelErrorFallback({ label, error, onRetry }: FallbackProps) {
  const [copied, copy] = useCopyDetails(label, error);
  return (
    <Box
      role="alert"
      grow="Yes"
      direction="Column"
      alignItems="Center"
      justifyContent="Center"
      gap="400"
      style={{ padding: config.space.S400, minWidth: 0, minHeight: 0 }}
    >
      <Icon src={Icons.Warning} size="600" style={{ color: color.Critical.Main }} />
      <Box direction="Column" alignItems="Center" gap="100" style={{ maxWidth: 360 }}>
        <Text size="H4" align="Center">
          {label} couldn&apos;t be displayed
        </Text>
        <Text size="T300" priority="300" align="Center">
          Something went wrong here, but the rest of the app still works. Try again, or reload if it
          keeps happening.
        </Text>
      </Box>
      <Box gap="200" wrap="Wrap" justifyContent="Center">
        <Button variant="Primary" fill="Soft" size="300" radii="300" onClick={onRetry}>
          <Text size="B300">Try again</Text>
        </Button>
        <Button variant="Secondary" fill="Soft" size="300" radii="300" onClick={reloadApp}>
          <Text size="B300">Reload app</Text>
        </Button>
        <Button variant="Secondary" fill="None" size="300" radii="300" onClick={copy}>
          <Text size="B300">{copied ? 'Copied' : 'Copy details'}</Text>
        </Button>
      </Box>
    </Box>
  );
}

/** A single row, for thin regions such as the room header or composer. */
export function InlineErrorFallback({ label, error, onRetry }: FallbackProps) {
  const [copied, copy] = useCopyDetails(label, error);
  return (
    <Box
      role="alert"
      alignItems="Center"
      gap="200"
      wrap="Wrap"
      style={{ padding: config.space.S200, minWidth: 0 }}
    >
      <Icon src={Icons.Warning} size="100" style={{ color: color.Critical.Main }} />
      <Text size="T300" priority="400" style={{ flexGrow: 1, minWidth: 0 }}>
        {label} couldn&apos;t be displayed.
      </Text>
      <Chip variant="Primary" radii="Pill" onClick={onRetry}>
        <Text size="B300">Try again</Text>
      </Chip>
      <Chip variant="SurfaceVariant" radii="Pill" onClick={copy}>
        <Text size="B300">{copied ? 'Copied' : 'Copy details'}</Text>
      </Chip>
    </Box>
  );
}

/** An icon button, for the narrow sidebar column. */
export function IconErrorFallback({ label, error, onRetry }: FallbackProps) {
  return (
    <Box role="alert" justifyContent="Center" style={{ padding: config.space.S300 }}>
      <IconButton
        variant="Critical"
        fill="Soft"
        radii="400"
        onClick={onRetry}
        aria-label={`${label} couldn't be displayed. Try again.`}
        title={`${label} couldn't be displayed: ${getErrorMessage(error)}. Click to try again.`}
      >
        <Icon src={Icons.Warning} />
      </IconButton>
    </Box>
  );
}

type TimelineEventErrorTileProps = {
  eventType?: string;
  error: unknown;
  onRetry?: () => void;
  inset?: string;
};

/** Stands in for one timeline event that failed to render. */
export function TimelineEventErrorTile({
  eventType,
  error,
  onRetry,
  inset,
}: TimelineEventErrorTileProps) {
  const [copied, copy] = useCopyDetails(`Timeline event ${eventType ?? ''}`.trim(), error);
  return (
    <Box
      alignItems="Center"
      gap="200"
      wrap="Wrap"
      style={{
        padding: `${config.space.S100} ${config.space.S400}`,
        paddingLeft: inset,
        minWidth: 0,
      }}
    >
      <Icon src={Icons.Warning} size="50" style={{ color: color.Critical.Main }} />
      <Text size="T200" priority="300" style={{ minWidth: 0 }}>
        <i>Couldn&apos;t display this message{eventType ? ` (${eventType})` : ''}</i>
      </Text>
      {onRetry && (
        <Chip size="400" variant="SurfaceVariant" radii="Pill" onClick={onRetry}>
          <Text size="B300">Try again</Text>
        </Chip>
      )}
      <Chip size="400" variant="SurfaceVariant" radii="Pill" onClick={copy}>
        <Text size="B300">{copied ? 'Copied' : 'Copy details'}</Text>
      </Chip>
    </Box>
  );
}

type DialogErrorFallbackProps = {
  label: string;
  error: unknown;
  onClose: () => void;
  /** An always-mounted feature crashed and stays off until reload. */
  stoppedFeature?: boolean;
};

/** Replaces a dialog or overlay that crashed with one the user can close. */
export function DialogErrorFallback({
  label,
  error,
  onClose,
  stoppedFeature = false,
}: DialogErrorFallbackProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const primaryRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const [copied, copy] = useCopyDetails(label, error);
  const closeButton = (
    <Button
      ref={stoppedFeature ? undefined : primaryRef}
      variant={stoppedFeature ? 'Secondary' : 'Primary'}
      fill={stoppedFeature ? 'Soft' : 'Solid'}
      onClick={onClose}
    >
      <Text size="B400">Close</Text>
    </Button>
  );
  const reloadButton = (
    <Button
      ref={stoppedFeature ? primaryRef : undefined}
      variant={stoppedFeature ? 'Primary' : 'Secondary'}
      fill={stoppedFeature ? 'Solid' : 'Soft'}
      onClick={reloadApp}
    >
      <Text size="B400">Reload app</Text>
    </Button>
  );
  return (
    <Overlay open backdrop={<OverlayBackdrop />}>
      <OverlayCenter>
        <FocusTrap
          focusTrapOptions={{
            // The crashed dialog's DOM is gone, so focus would sit on <body>.
            initialFocus: () => primaryRef.current ?? dialogRef.current ?? false,
            returnFocusOnDeactivate: false,
            clickOutsideDeactivates: true,
            onDeactivate: onClose,
            escapeDeactivates: stopPropagation,
            fallbackFocus: () => dialogRef.current as HTMLDivElement,
          }}
        >
          <Dialog
            ref={dialogRef}
            tabIndex={-1}
            variant="Surface"
            role="alertdialog"
            aria-modal
            aria-labelledby={titleId}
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
                <Text id={titleId} size="H4">
                  {stoppedFeature ? `${label} stopped working` : `${label} ran into a problem`}
                </Text>
              </Box>
              <IconButton size="300" radii="300" onClick={onClose} aria-label="Close">
                <Icon src={Icons.Cross} />
              </IconButton>
            </Header>
            <Box style={{ padding: config.space.S400 }} direction="Column" gap="400">
              <Text priority="400">
                {stoppedFeature
                  ? 'It is turned off until you reload the app. Everything else still works.'
                  : 'Something went wrong, so this was closed. The rest of the app still works. If it keeps happening, reload the app.'}
              </Text>
              <Text size="T200" priority="300" style={{ overflowWrap: 'anywhere' }}>
                {getErrorMessage(error)}
              </Text>
              <Box direction="Column" gap="200">
                {stoppedFeature ? reloadButton : closeButton}
                {stoppedFeature ? closeButton : reloadButton}
                <Button variant="Secondary" fill="None" onClick={copy}>
                  <Text size="B400">{copied ? 'Copied' : 'Copy details'}</Text>
                </Button>
              </Box>
            </Box>
          </Dialog>
        </FocusTrap>
      </OverlayCenter>
    </Overlay>
  );
}

/** Last resort: the whole app failed. Must not depend on any app context. */
export function AppErrorScreen({ error }: { error: unknown }) {
  const [copied, copy] = useCopyDetails('App', error);
  return (
    <Box
      role="alert"
      grow="Yes"
      direction="Column"
      alignItems="Center"
      justifyContent="Center"
      gap="400"
      style={{
        minHeight: '100%',
        padding: config.space.S400,
        backgroundColor: color.Background.Container,
        color: color.Background.OnContainer,
      }}
    >
      <Icon src={Icons.Warning} size="600" style={{ color: color.Critical.Main }} />
      <Box direction="Column" alignItems="Center" gap="100" style={{ maxWidth: 420 }}>
        <Text size="H3" align="Center">
          Something went wrong
        </Text>
        <Text size="T300" priority="300" align="Center">
          The app hit an unexpected error. Reloading usually fixes it. If it keeps happening, copy
          the details and include them in a bug report.
        </Text>
      </Box>
      <Box gap="200" wrap="Wrap" justifyContent="Center">
        <Button variant="Primary" radii="300" onClick={reloadApp}>
          <Text size="B400">Reload app</Text>
        </Button>
        <Button variant="Secondary" fill="Soft" radii="300" onClick={copy}>
          <Text size="B400">{copied ? 'Copied' : 'Copy details'}</Text>
        </Button>
      </Box>
      <Text
        as="pre"
        size="T200"
        priority="300"
        style={{
          maxWidth: '100%',
          whiteSpace: 'pre-wrap',
          overflowWrap: 'anywhere',
          textAlign: 'center',
        }}
      >
        {getErrorMessage(error)}
      </Text>
    </Box>
  );
}
