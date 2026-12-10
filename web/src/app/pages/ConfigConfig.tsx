import { Box, Button, Dialog, Icon, Icons, Spinner, Text, color, config } from 'folds';
import React, { useEffect } from 'react';
import { SplashScreen } from '../components/splash-screen';
import { DiracMark } from '../components/dirac-mark';
import { BackendStartError, StartWait } from '../state/backend';
import { carryOverAndReload } from '../state/updateCarry';
import { askOtherTabsToUpdate } from '../state/webUpdate';

const WAITING: Record<StartWait, string> = {
  callElsewhere:
    'Dirac was updated. A call is going on in another Dirac tab; this tab opens when the call ends.',
  sendingElsewhere:
    'Dirac was updated. A message or file is still being sent in another Dirac tab; this tab opens once it is through.',
  olderVersion:
    'An older version of Dirac is open in another tab. This tab opens once that tab is updated, closed or reloaded; updating it keeps what is open and typed there.',
};

type ConfigConfigLoadingProps = {
  /** Why the start waits, if it does. */
  wait?: StartWait;
};
export function ConfigConfigLoading({ wait }: ConfigConfigLoadingProps) {
  return (
    <SplashScreen>
      <Box grow="Yes" direction="Column" gap="400" alignItems="Center" justifyContent="Center">
        <DiracMark size={56} label="Dirac" />
        <Spinner variant="Secondary" size="600" />
        <Text>Loading</Text>
        {wait && (
          <Text size="T300" align="Center" data-testid="backend-start-wait">
            {WAITING[wait]}
          </Text>
        )}
        {wait === 'olderVersion' && (
          <Button
            size="300"
            variant="Primary"
            fill="Soft"
            radii="300"
            onClick={askOtherTabsToUpdate}
            before={<Icon size="100" src={Icons.Download} />}
          >
            <Text size="B300">Update the Other Tab</Text>
          </Button>
        )}
      </Box>
    </SplashScreen>
  );
}

type BackendLoadErrorProps = {
  error: Error;
  retry: () => void;
};
const startProblem = (
  error: Error
): { title?: string; text: string; detail?: string; reload: boolean; update?: boolean } => {
  const reason = error instanceof BackendStartError ? error.reason : 'failed';
  switch (reason) {
    case 'otherTab':
      return {
        text: 'The app is already open in another tab. This browser can run it in one tab at a time.',
        reload: false,
      };
    case 'updated':
      // The same words and glyph as the update tile on the rail.
      return {
        title: 'Update Ready',
        text: 'Dirac was updated in another tab. Reload this tab to use the update. The open room and what you typed are kept.',
        reload: true,
        update: true,
      };
    case 'blocked':
      return {
        text: 'An older version of Dirac is open in another tab. Close or reload the other Dirac tabs, then reload this one.',
        reload: true,
      };
    case 'storage':
      return {
        text: 'Dirac cannot start in this browser window because IndexedDB storage is unavailable. Dirac needs it to keep your accounts and encryption keys. Allow site data or open a regular browser window, then try again.',
        reload: false,
      };
    case 'unsupported':
      return {
        text: 'This browser is too old to run Dirac: it cannot keep Dirac to one tab. Update the browser or use another one.',
        reload: false,
      };
    default:
      return { text: 'Failed to start the app.', detail: error.message, reload: false };
  }
};

export function BackendLoadError({ error, retry }: BackendLoadErrorProps) {
  const problem = startProblem(error);
  const { update } = problem;
  // A tab out of sight that another tab updated reloads by itself: it cannot
  // go on, and the user finds it on the new version when they come back.
  useEffect(() => {
    if (!update) return undefined;
    const reloadHidden = () => {
      if (document.hidden) carryOverAndReload();
    };
    reloadHidden();
    document.addEventListener('visibilitychange', reloadHidden);
    return () => document.removeEventListener('visibilitychange', reloadHidden);
  }, [update]);
  return (
    <SplashScreen>
      <Box grow="Yes" direction="Column" gap="400" alignItems="Center" justifyContent="Center">
        <Dialog>
          <Box
            style={{ padding: config.space.S400 }}
            direction="Column"
            gap="400"
            data-testid="backend-load-error"
          >
            {update && (
              <Icon
                size="600"
                src={Icons.Download}
                style={{ color: color.Success.Main }}
                aria-hidden
              />
            )}
            <Box direction="Column" gap="100">
              {problem.title && <Text size="H4">{problem.title}</Text>}
              <Text>{problem.text}</Text>
              {problem.detail && (
                <Text size="T300" style={{ color: color.Critical.Main }}>
                  {problem.detail}
                </Text>
              )}
            </Box>
            <Button
              variant={problem.reload ? 'Primary' : 'Critical'}
              onClick={
                // eslint-disable-next-line no-nested-ternary
                update
                  ? carryOverAndReload
                  : problem.reload
                  ? () => window.location.reload()
                  : retry
              }
            >
              <Text as="span" size="B400">
                {problem.reload ? 'Reload' : 'Retry'}
              </Text>
            </Button>
          </Box>
        </Dialog>
      </Box>
    </SplashScreen>
  );
}

type ConfigConfigErrorProps = {
  error: unknown;
  retry: () => void;
  ignore: () => void;
};
export function ConfigConfigError({ error, retry, ignore }: ConfigConfigErrorProps) {
  return (
    <SplashScreen>
      <Box grow="Yes" direction="Column" gap="400" alignItems="Center" justifyContent="Center">
        <Dialog>
          <Box style={{ padding: config.space.S400 }} direction="Column" gap="400">
            <Box direction="Column" gap="100">
              <Text>Failed to load client configuration file.</Text>
              {typeof error === 'object' &&
                error &&
                'message' in error &&
                typeof error.message === 'string' && (
                  <Text size="T300" style={{ color: color.Critical.Main }}>
                    {error.message}
                  </Text>
                )}
            </Box>
            <Button variant="Critical" onClick={retry}>
              <Text as="span" size="B400">
                Retry
              </Text>
            </Button>
            <Button variant="Critical" onClick={ignore} fill="Soft">
              <Text as="span" size="B400">
                Continue
              </Text>
            </Button>
          </Box>
        </Dialog>
      </Box>
    </SplashScreen>
  );
}
