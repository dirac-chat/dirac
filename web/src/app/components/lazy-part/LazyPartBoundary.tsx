import React, { Component, ErrorInfo, ReactNode, useRef } from 'react';
import { Box, Button, Icon, Icons, Text, color, config } from 'folds';
import { usePushNotice } from '../../hooks/useNotice';
import { isLazyPartLoadError } from './lazyPart';

type CatcherProps = {
  onFailed?: (error: unknown) => void;
  /** Shown in the part's place after a failed load; `retry` loads it again here. */
  fallback: (retry: () => void) => ReactNode;
  children: ReactNode;
};

type CatcherState = { didCatch: boolean; error: unknown };

/**
 * Catches only a lazy part's failed load, in place of the part alone. Any
 * other error goes on to the boundary above, as it did before.
 */
export class LazyPartCatcher extends Component<CatcherProps, CatcherState> {
  constructor(props: CatcherProps) {
    super(props);
    this.state = { didCatch: false, error: undefined };
  }

  static getDerivedStateFromError(error: unknown): CatcherState {
    return { didCatch: true, error };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    if (!isLazyPartLoadError(error)) return;
    // The next render of the part, in this place or another, loads it again.
    error.part.forgetFailure();
    // eslint-disable-next-line no-console
    console.warn('A part of the app could not be loaded:', error.reason, info.componentStack);
    const { onFailed } = this.props;
    onFailed?.(error.reason);
  }

  retry = () => this.setState({ didCatch: false, error: undefined });

  render() {
    const { didCatch, error } = this.state;
    const { fallback, children } = this.props;
    if (!didCatch) return children;
    if (!isLazyPartLoadError(error)) throw error;
    return fallback(this.retry);
  }
}

type LoadFailedProps = {
  label: string;
  onRetry: () => void;
  onClose?: () => void;
};

/** Said in the place of a dialog's or a page's content that could not be loaded. */
export function LazyPartLoadFailed({ label, onRetry, onClose }: LoadFailedProps) {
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
          {label} couldn&apos;t be loaded
        </Text>
        <Text size="T300" priority="300" align="Center">
          Check your connection and try again.
        </Text>
      </Box>
      <Box gap="200" wrap="Wrap" justifyContent="Center">
        <Button variant="Primary" fill="Soft" size="300" radii="300" onClick={onRetry}>
          <Text size="B300">Try again</Text>
        </Button>
        {onClose && (
          <Button variant="Secondary" fill="Soft" size="300" radii="300" onClick={onClose}>
            <Text size="B300">Close</Text>
          </Button>
        )}
      </Box>
    </Box>
  );
}

type LazyPartBoundaryProps = {
  /** What could not be loaded, as a noun phrase: "The emoji picker", "Settings". */
  label: string;
  /**
   * How a failed load shows. `notice` (the default): the part shows nothing,
   * `onFailed` closes whatever opened it, and a notice above the composer
   * says what happened. `message`: the part's place says so, with Try again.
   */
  show?: 'notice' | 'message';
  /** After a failed load, e.g. to close the menu or viewer that opened the part. */
  onFailed?: () => void;
  /** With `message`: a Close button beside Try again. */
  onClose?: () => void;
  /** With `message`: shown with it, e.g. to handle Back while it is up. */
  besideMessage?: ReactNode;
  children: ReactNode;
};

/**
 * Wraps a `lazyPart` (and the `Suspense` it loads under, if that is to go
 * with it). A load that failed, as when the connection dropped, takes only
 * the part off the screen, never what is around it, and the next time the
 * part shows it is loaded again.
 */
export function LazyPartBoundary({
  label,
  show = 'notice',
  onFailed,
  onClose,
  besideMessage,
  children,
}: LazyPartBoundaryProps) {
  const pushNotice = usePushNotice();
  const onFailedRef = useRef(onFailed);
  onFailedRef.current = onFailed;
  return (
    <LazyPartCatcher
      onFailed={() => {
        if (show === 'notice') {
          pushNotice(`${label} couldn't be loaded. Check your connection and try again.`, 'error');
        }
        onFailedRef.current?.();
      }}
      fallback={(retry) =>
        show === 'message' ? (
          <>
            <LazyPartLoadFailed label={label} onRetry={retry} onClose={onClose} />
            {besideMessage}
          </>
        ) : null
      }
    >
      {children}
    </LazyPartCatcher>
  );
}
