import React, {
  Component,
  ComponentType,
  ErrorInfo,
  ReactNode,
  useEffect,
  useRef,
  useState,
} from 'react';
import { useLocation, useRouteError } from 'react-router-dom';
import { reportBoundaryError } from './errorReport';
import {
  AppErrorScreen,
  DialogErrorFallback,
  IconErrorFallback,
  InlineErrorFallback,
  PanelErrorFallback,
  TimelineEventErrorTile,
} from './ErrorFallbacks';

const keysChanged = (prev: unknown[] = [], next: unknown[] = []) =>
  prev.length !== next.length || prev.some((key, i) => !Object.is(key, next[i]));

type ContainedErrorBoundaryProps = {
  scope: string;
  /** Retry rendering when any of these change after a crash. */
  resetKeys?: unknown[];
  fallback: (error: unknown, reset: () => void) => ReactNode;
  children: ReactNode;
};

type ContainedErrorBoundaryState = { didCatch: boolean; error: unknown };

/**
 * Deliberately minimal: no context provider, so re-rendering one costs nothing
 * extra. The timeline renders one per event on every timeline render. A
 * separate `didCatch` flag keeps `throw null` resettable.
 */
class ContainedErrorBoundary extends Component<
  ContainedErrorBoundaryProps,
  ContainedErrorBoundaryState
> {
  constructor(props: ContainedErrorBoundaryProps) {
    super(props);
    this.state = { didCatch: false, error: undefined };
  }

  static getDerivedStateFromError(error: unknown): ContainedErrorBoundaryState {
    return { didCatch: true, error };
  }

  componentDidUpdate(
    prevProps: ContainedErrorBoundaryProps,
    prevState: ContainedErrorBoundaryState
  ) {
    const { resetKeys } = this.props;
    const { didCatch } = this.state;
    // Skip the update that caught the error: if a key change caused the crash,
    // retrying on it would loop.
    if (didCatch && prevState.didCatch && keysChanged(prevProps.resetKeys, resetKeys)) {
      this.reset();
    }
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    const { scope } = this.props;
    reportBoundaryError(scope, error, info);
  }

  reset = () => this.setState({ didCatch: false, error: undefined });

  render() {
    const { didCatch, error } = this.state;
    const { fallback, children } = this.props;
    return didCatch ? fallback(error, this.reset) : children;
  }
}

const panelFallbacks = {
  panel: PanelErrorFallback,
  inline: InlineErrorFallback,
  icon: IconErrorFallback,
};

type PanelErrorBoundaryProps = {
  /** What broke, as a noun phrase: "Timeline", "Room list", "This page". */
  label: string;
  variant?: keyof typeof panelFallbacks;
  /** Extra values that retry rendering when they change, besides navigation. */
  resetKeys?: unknown[];
  /** Keeps the fallback in the region's shape, e.g. a fixed-width nav column. */
  fallbackContainer?: ComponentType<{ children: ReactNode }>;
  children: ReactNode;
};

/**
 * Contains a crash to one layout region. Navigating elsewhere retries it, so a
 * page that fails for one room doesn't stay broken for the next.
 * Must be rendered inside the router.
 */
export function PanelErrorBoundary({
  label,
  variant = 'panel',
  resetKeys = [],
  fallbackContainer: Container = React.Fragment,
  children,
}: PanelErrorBoundaryProps) {
  const { pathname } = useLocation();
  const Fallback = panelFallbacks[variant];
  return (
    <ContainedErrorBoundary
      scope={label}
      resetKeys={[pathname, ...resetKeys]}
      fallback={(error, reset) => (
        <Container>
          <Fallback label={label} error={error} onRetry={reset} />
        </Container>
      )}
    >
      {children}
    </ContainedErrorBoundary>
  );
}

type DismissibleDialogFallbackProps = {
  label: string;
  error: unknown;
  onClose?: () => void;
  stoppedFeature?: boolean;
};

function DismissibleDialogFallback({
  label,
  error,
  onClose,
  stoppedFeature,
}: DismissibleDialogFallbackProps) {
  const [dismissed, setDismissed] = useState(false);
  // focus-trap calls its onDeactivate again when it unmounts, and keeps the
  // first render's options. Close once, with the latest handler.
  const closedRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const close = () => {
    if (closedRef.current) return;
    closedRef.current = true;
    setDismissed(true);
    onCloseRef.current?.();
  };
  if (dismissed) return null;
  return (
    <DialogErrorFallback
      label={label}
      error={error}
      onClose={close}
      stoppedFeature={stoppedFeature}
    />
  );
}

type DialogErrorBoundaryProps = {
  /** What broke, as a noun phrase: "Room settings", "This dialog". */
  label: string;
  /**
   * Closes whatever opened the dialog. Without it, closing the error only hides
   * it until `resetKeys` change, so a still-open state can't crash in a loop.
   */
  onClose?: () => void;
  resetKeys?: unknown[];
  children: ReactNode;
};

/** Contains a crash in a dialog or overlay, replacing it with a closable error dialog. */
export function DialogErrorBoundary({
  label,
  onClose,
  resetKeys,
  children,
}: DialogErrorBoundaryProps) {
  return (
    <ContainedErrorBoundary
      scope={label}
      resetKeys={resetKeys}
      fallback={(error) => (
        <DismissibleDialogFallback label={label} error={error} onClose={onClose} />
      )}
    >
      {children}
    </ContainedErrorBoundary>
  );
}

/**
 * For always-mounted client features (outbox, prompts, verification). One that
 * crashes stays off until the app reloads, and says so once, rather than
 * retrying on every navigation and reopening the error each time.
 */
export function FeatureErrorBoundary({ label, children }: { label: string; children: ReactNode }) {
  return (
    <ContainedErrorBoundary
      scope={label}
      fallback={(error) => <DismissibleDialogFallback label={label} error={error} stoppedFeature />}
    >
      {children}
    </ContainedErrorBoundary>
  );
}

type TimelineEventErrorBoundaryProps = {
  eventType?: string;
  inset?: string;
  children: ReactNode;
};

/** Contains a crash to one timeline event, so one bad event can't take down the room. */
export function TimelineEventErrorBoundary({
  eventType,
  inset,
  children,
}: TimelineEventErrorBoundaryProps) {
  return (
    <ContainedErrorBoundary
      scope={`Timeline event ${eventType}`}
      fallback={(error, reset) => (
        <TimelineEventErrorTile eventType={eventType} error={error} onRetry={reset} inset={inset} />
      )}
    >
      {children}
    </ContainedErrorBoundary>
  );
}

/** Top-level boundary for anything above the router, including App's own hooks. */
export function AppErrorBoundary({ children }: { children: ReactNode }) {
  return (
    <ContainedErrorBoundary scope="App" fallback={(error) => <AppErrorScreen error={error} />}>
      {children}
    </ContainedErrorBoundary>
  );
}

/** Router `errorElement`: replaces React Router's bare default error page. */
export function RouteErrorScreen() {
  const error = useRouteError();
  useEffect(() => reportBoundaryError('Route', error), [error]);
  return <AppErrorScreen error={error} />;
}
