import { sessionsKeptBy } from '../../host/ways';
import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { TopBanner } from '../../components/TopBanner';
import { useAccount, useReplica, useStreamValue } from '../../../backend/hooks';
import { Session } from '../../../backend/protocol.gen';
import { unreachableText } from './unreachable';
import { useReturnsFromAway } from '../../hooks/useReturnsFromAway';
import { useServerLost } from '../../state/serverConnection';
import { onPageStorageWriteProblem, pageStorageWriteProblem } from '../../../backend/pageStorage';
import { bridgeFault, onBridgeFault } from '../../../backend/bridgeHealth';
import { carryOverAndRestart } from '../../state/updateCarry';
import { isAndroid } from '../../utils/user-agent';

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
 *
 * A phone that comes back to the app after a while begins anew: the sync was
 * stopped in between, and what it said before that tells nothing about now.
 * The banner is gone then, and comes only if the sync does not get through.
 */
export function useDownForAWhile(down: boolean, waited = false): boolean {
  const returns = useReturnsFromAway();
  const [said, setSaid] = useState({ shown: false, returns });
  const shown = said.shown && said.returns === returns;
  // Whether the backend had waited before the page came back.
  const [before, setBefore] = useState({ waited: false, returns });
  if (before.returns !== returns) setBefore({ waited, returns });
  else if (before.waited && !waited) setBefore({ waited: false, returns });
  const waitedNow = waited && !before.waited && before.returns === returns;
  useEffect(() => {
    if (down === shown) return undefined;
    if (down && waitedNow) {
      setSaid({ shown: true, returns });
      return undefined;
    }
    const timer = window.setTimeout(
      () => setSaid({ shown: down, returns }),
      down ? SHOW_AFTER_MS : HIDE_AFTER_MS
    );
    return () => window.clearTimeout(timer);
  }, [down, shown, waitedNow, returns]);
  return shown;
}

/** Also available while startup is waiting for the first accounts snapshot. */
export function BridgeStatus() {
  const fault = useSyncExternalStore(onBridgeFault, bridgeFault, () => undefined);
  if (!fault) return null;
  return (
    <TopBanner
      variant="Critical"
      data-testid="bridge-stopped"
      action={{
        label: 'Restart',
        onClick: () => {
          carryOverAndRestart(isAndroid() || fault === 'nothing');
        },
      }}
    >
      Dirac is waiting for a reply. Retrying automatically…
    </TopBanner>
  );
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
  // Streams on screen that never answered, though asked again (`Replica`):
  // what they show stays as it is, and this says why it does not fill in.
  // Only this account's and the app's: other accounts kept open in the
  // background are not on this screen.
  const replica = useReplica();
  const silent = useSyncExternalStore(replica.onSilent, replica.silent).filter(
    (store) => store.account === undefined || store.account === account
  );
  const notLoaded = (
    <TopBanner
      variant="Warning"
      data-testid="not-loaded"
      action={{ label: 'Try Again', onClick: () => replica.askAgain() }}
    >
      Part of this screen has not loaded yet.
    </TopBanner>
  );

  const fault = useSyncExternalStore(onBridgeFault, bridgeFault, () => undefined);
  if (fault) return null;
  if (notKept) {
    return (
      <TopBanner variant="Critical" data-testid="page-storage-not-kept">
        {`Dirac could not save your settings and drafts on this device (${notKept}). It keeps trying.`}
      </TopBanner>
    );
  }

  if (serverLost) {
    return (
      <TopBanner variant="Warning">
        {sessionsKeptBy() === 'desktop'
          ? 'Dirac is not running. This tab connects again when Dirac starts.'
          : 'Connection to the Dirac server lost! Reconnecting...'}
      </TopBanner>
    );
  }

  if (!shown) return silent.length > 0 ? notLoaded : null;
  const said = down ? session : last.current;
  const sync = said?.sync;

  if (said?.unreachable) {
    return <TopBanner variant="Critical">{unreachableText(said.unreachable.message)}</TopBanner>;
  }
  if (sync === 'offline') {
    return <TopBanner variant="Warning">Connection Lost! Reconnecting...</TopBanner>;
  }
  if (sync === 'error') {
    return <TopBanner variant="Critical">Connection Lost!</TopBanner>;
  }
  return silent.length > 0 ? notLoaded : null;
}
