import { Box, Button, Dialog, Icon, Icons, Spinner, Text, color, config, toRem } from 'folds';
import React, { useCallback, useEffect, useState } from 'react';
import { SplashLoading, SplashScreen } from '../components/splash-screen';
import { BackendStartError, StartWait } from '../state/backend';
import { carryOverAndReload } from '../state/updateCarry';
import { askOtherTabsToUpdate } from '../state/webUpdate';
import { setAsideUnreadableData } from '../../backend/storeEncryption';
import { StartAction, startActions, startProblem } from './startProblem';

const WAITING: Record<StartWait, string> = {
  callElsewhere:
    'Dirac was updated. This tab will finish loading when the call in the other tab ends.',
  sendingElsewhere:
    'Dirac was updated. This tab will finish loading when the other tab finishes sending messages and files.',
  olderVersion:
    'An older version of Dirac is open in another tab. Update, reload or close that tab to continue. Updating keeps the open room and your draft.',
};

type ConfigConfigLoadingProps = {
  /** Why the start waits, if it does. */
  wait?: StartWait;
};
export function ConfigConfigLoading({ wait }: ConfigConfigLoadingProps) {
  return (
    <SplashLoading>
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
    </SplashLoading>
  );
}

/** The same above the rooms kept from an earlier run (`keptStart.ts`), which stay. */
export function StartWaitNotice({ wait }: { wait: StartWait }) {
  return (
    <Box
      role="status"
      data-testid="backend-start-wait"
      alignItems="Center"
      gap="300"
      style={{
        position: 'fixed',
        top: `calc(var(--safe-area-top) + ${config.space.S200})`,
        left: '50%',
        transform: 'translateX(-50%)',
        zIndex: 1000,
        width: `min(calc(100vw - ${toRem(32)}), ${toRem(560)})`,
        padding: `${config.space.S200} ${config.space.S400}`,
        borderRadius: config.radii.R400,
        backgroundColor: color.Warning.Container,
        color: color.Warning.OnContainer,
        border: `${config.borderWidth.B300} solid ${color.Warning.ContainerLine}`,
        boxShadow: config.shadow.E200,
      }}
    >
      <Box grow="Yes">
        <Text size="T300">{WAITING[wait]}</Text>
      </Box>
      {wait === 'olderVersion' && (
        <Button
          size="300"
          variant="Warning"
          fill="Solid"
          radii="300"
          onClick={askOtherTabsToUpdate}
        >
          <Text size="B300">Update the Other Tab</Text>
        </Button>
      )}
    </Box>
  );
}

type BackendLoadErrorProps = {
  error: Error;
  retry: () => void;
};

export function BackendLoadError({ error, retry }: BackendLoadErrorProps) {
  const problem = startProblem(
    error instanceof BackendStartError ? error.reason : 'failed',
    error.message
  );
  const { update } = problem;
  const [confirming, setConfirming] = useState(false);
  const [settingAside, setSettingAside] = useState(false);
  const [setAsideError, setSetAsideError] = useState<string>();
  // Only at the user's word, confirmed: the data moves to a folder of its
  // own, and the app starts afresh, at the sign-in.
  const signInAgain = useCallback(() => {
    setSettingAside(true);
    setSetAsideError(undefined);
    setAsideUnreadableData().then(
      () => window.location.reload(),
      (e: unknown) => {
        setSettingAside(false);
        setSetAsideError(String(e));
      }
    );
  }, []);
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
  const run = (action: StartAction) => {
    if (action.action === 'setAside') setConfirming(true);
    else if (update) carryOverAndReload();
    else if (action.action === 'reload') window.location.reload();
    else retry();
  };
  const setAside = startActions(problem).find((action) => action.action === 'setAside');
  return (
    <SplashScreen>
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
            {problem.more && <Text>{problem.more}</Text>}
            {problem.detail && (
              <Text size="T300" style={{ color: color.Critical.Main, overflowWrap: 'anywhere' }}>
                {problem.detail}
              </Text>
            )}
          </Box>
          {confirming && setAside ? (
            <Box direction="Column" gap="200" data-testid="store-key-confirm">
              <Text>{setAside.confirm}</Text>
              <Button
                variant="Critical"
                onClick={signInAgain}
                disabled={settingAside}
                data-testid="store-key-sign-in-again"
                before={settingAside ? <Spinner size="100" variant="Critical" /> : undefined}
              >
                <Text as="span" size="B400">
                  Move the Data and Sign In Again
                </Text>
              </Button>
              <Button
                variant="Secondary"
                fill="Soft"
                onClick={() => setConfirming(false)}
                disabled={settingAside}
              >
                <Text as="span" size="B400">
                  Cancel
                </Text>
              </Button>
            </Box>
          ) : (
            startActions(problem).map((action) => (
              <Button
                key={action.action}
                // eslint-disable-next-line no-nested-ternary
                variant={!action.primary ? 'Secondary' : problem.reload ? 'Primary' : 'Critical'}
                fill={action.primary ? undefined : 'Soft'}
                onClick={() => run(action)}
                data-testid={action.action === 'setAside' ? 'store-key-set-aside' : undefined}
              >
                <Text as="span" size="B400">
                  {action.label}
                </Text>
              </Button>
            ))
          )}
          {setAsideError && (
            <Text size="T300" style={{ color: color.Critical.Main }}>
              {`The data could not be moved: ${setAsideError}`}
            </Text>
          )}
        </Box>
      </Dialog>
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
    </SplashScreen>
  );
}
