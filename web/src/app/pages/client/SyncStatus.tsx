import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Box, config, Line, Text } from 'folds';
import { ContainerColor } from '../../styles/ContainerColor.css';
import { useAccount, useStreamValue } from '../../../backend/hooks';
import { Session } from '../../../backend/protocol.gen';
import { unreachableText } from './unreachable';
import { useServerLost } from '../../state/serverConnection';
import { desktopTabHost } from '../../../backend/serverHost';
import { onPageStorageWriteProblem, pageStorageWriteProblem } from '../../../backend/pageStorage';

/**
 * How long the sync must have been stopped before the banner says so. A
 * request the homeserver refused or answered late, or a session renewal,
 * stops the sync, which starts again within moments: that is no lost
 * connection to tell about.
 */
export const SHOW_AFTER_MS = 5_000;

/**
 * How long the sync must run again before the banner goes. While the
 * homeserver cannot be reached, each try to start the sync again shows it
 * running for a moment before it stops again.
 */
export const HIDE_AFTER_MS = 2_000;

const isDown = (session: Session | undefined): boolean =>
  session?.sync === 'offline' || session?.sync === 'error';

/**
 * Whether the banner shows: once the sync has been down for
 * `SHOW_AFTER_MS`, or at once when the backend has waited already
 * (`waited`: the homeserver refused the sync for a while), until it has
 * run again for `HIDE_AFTER_MS`.
 */
export function useDownForAWhile(down: boolean, waited = false): boolean {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (down === shown) return undefined;
    if (down && waited) {
      setShown(true);
      return undefined;
    }
    const timer = window.setTimeout(() => setShown(down), down ? SHOW_AFTER_MS : HIDE_AFTER_MS);
    return () => window.clearTimeout(timer);
  }, [down, shown, waited]);
  return shown;
}

/** A banner while the account's sync has not been running for a while. */
export function SyncStatus() {
  const account = useAccount();
  const session = useStreamValue('session', {}, account);
  const down = isDown(session);
  const shown = useDownForAWhile(down, down && session?.refused === true);
  // While it goes, the banner keeps saying what it said.
  const last = useRef(session);
  if (down) last.current = session;
  // What the account's stream last said is not current while the page
  // cannot reach the Dirac server that runs it.
  const serverLost = useDownForAWhile(useServerLost());
  // The desktop app could not keep the last change to the settings or a
  // draft; it tries again (`pageStorage.ts`).
  const notKept = useSyncExternalStore(
    onPageStorageWriteProblem,
    pageStorageWriteProblem,
    () => undefined
  );

  if (notKept) {
    return (
      <Box direction="Column" shrink="No">
        <Box
          className={ContainerColor({ variant: 'Critical' })}
          style={{ padding: `${config.space.S100} ${config.space.S300}` }}
          alignItems="Center"
          justifyContent="Center"
          data-testid="page-storage-not-kept"
        >
          <Text size="L400" align="Center">
            {`Dirac could not save your settings and drafts on this device (${notKept}). It keeps trying.`}
          </Text>
        </Box>
        <Line variant="Critical" size="300" />
      </Box>
    );
  }

  if (serverLost) {
    return (
      <Box direction="Column" shrink="No">
        <Box
          className={ContainerColor({ variant: 'Warning' })}
          style={{ padding: `${config.space.S100} ${config.space.S300}` }}
          alignItems="Center"
          justifyContent="Center"
        >
          <Text size="L400" align="Center">
            {desktopTabHost()
              ? 'Dirac is not running. This tab connects again when Dirac starts.'
              : 'Connection to the Dirac server lost! Reconnecting...'}
          </Text>
        </Box>
        <Line variant="Warning" size="300" />
      </Box>
    );
  }

  if (!shown) return null;
  const said = down ? session : last.current;
  const sync = said?.sync;

  if (said?.unreachable) {
    return (
      <Box direction="Column" shrink="No">
        <Box
          className={ContainerColor({ variant: 'Critical' })}
          style={{ padding: `${config.space.S100} ${config.space.S300}` }}
          alignItems="Center"
          justifyContent="Center"
        >
          <Text size="L400" align="Center">
            {unreachableText(said.unreachable.message)}
          </Text>
        </Box>
        <Line variant="Critical" size="300" />
      </Box>
    );
  }

  if (sync === 'offline') {
    return (
      <Box direction="Column" shrink="No">
        <Box
          className={ContainerColor({ variant: 'Warning' })}
          style={{ padding: `${config.space.S100} 0` }}
          alignItems="Center"
          justifyContent="Center"
        >
          <Text size="L400">Connection Lost! Reconnecting...</Text>
        </Box>
        <Line variant="Warning" size="300" />
      </Box>
    );
  }

  if (sync === 'error') {
    return (
      <Box direction="Column" shrink="No">
        <Box
          className={ContainerColor({ variant: 'Critical' })}
          style={{ padding: `${config.space.S100} 0` }}
          alignItems="Center"
          justifyContent="Center"
        >
          <Text size="L400">Connection Lost!</Text>
        </Box>
        <Line variant="Critical" size="300" />
      </Box>
    );
  }

  return null;
}
