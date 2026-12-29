import React, {
  ReactElement,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { useSetAtom } from 'jotai';
import { sessionsKeptBy } from '../../host/ways';
import { TopBanner, TopBannerPlace } from '../../components/TopBanner';
import { RestartQuestion } from '../../components/RestartQuestion';
import { ReadFailuresContext } from '../../features/room/NoticeToasts';
import { useAccount, useReplica, useSignIn, useStreamValue } from '../../../backend/hooks';
import { unreachableText } from './unreachable';
import { useReturnsFromAway } from '../../hooks/useReturnsFromAway';
import { useAppRestart } from '../../state/appRestart';
import { useServerLost } from '../../state/serverConnection';
import { onPageStorageWriteProblem, pageStorageWriteProblem } from '../../../backend/pageStorage';
import { bridgeFault, onBridgeFault } from '../../../backend/bridgeHealth';
import { carryOverAndRestart, type RestartLoses } from '../../state/updateCarry';
import { isAndroid } from '../../utils/user-agent';
import {
  droppedHereAtom,
  droppedPlaceOf,
  droppedText,
  markTold,
  ROW_BACK_WITHIN_MS,
  untold,
  whereToTell,
} from '../../utils/droppedSends';

/**
 * How long the connection must have been lost before the banner says so. The
 * backend calls it lost only while nothing answers: a homeserver that refuses
 * requests or answers late can be reached (`stall.rs`).
 */
export const SHOW_AFTER_MS = 5_000;

/** How long this page must reach its Dirac server again before the banner goes. */
const HIDE_AFTER_MS = 2_000;

/**
 * Whether the banner shows: once something has been `down` for
 * `SHOW_AFTER_MS`, or at once when the backend has waited already
 * (`waited`: the homeserver has not answered normally for a minute), until it
 * is up again, for `hideAfter` if that is given.
 *
 * A phone that comes back to the app after a while begins anew: the sync was
 * stopped in between, and what it said before that tells nothing about now.
 * The banner is gone then, and comes only if the sync does not get through.
 */
export function useDownForAWhile(down: boolean, waited = false, hideAfter = 0): boolean {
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
    if (down ? waitedNow : hideAfter === 0) {
      setSaid({ shown: down, returns });
      return undefined;
    }
    const timer = window.setTimeout(
      () => setSaid({ shown: down, returns }),
      down ? SHOW_AFTER_MS : hideAfter
    );
    return () => window.clearTimeout(timer);
  }, [down, shown, waitedNow, returns, hideAfter]);
  return shown;
}

/** Also available while startup is waiting for the first accounts snapshot. */
export function BridgeStatus() {
  const fault = useSyncExternalStore(onBridgeFault, bridgeFault, () => undefined);
  const [question, setQuestion] = useState<{
    loses: RestartLoses;
    answer: (goOn: boolean) => void;
  }>();
  const askGoOn = (loses: RestartLoses) =>
    new Promise<boolean>((resolve) => {
      setQuestion({
        loses,
        answer: (goOn) => {
          setQuestion(undefined);
          resolve(goOn);
        },
      });
    });
  return (
    <>
      <TopBannerPlace>
        {fault ? (
          <TopBanner
            variant="Critical"
            data-testid="bridge-stopped"
            action={{
              label: 'Restart',
              onClick: () => {
                carryOverAndRestart(isAndroid() || fault === 'nothing', askGoOn);
              },
            }}
          >
            Dirac is waiting for a reply. Retrying automatically…
          </TopBanner>
        ) : null}
      </TopBannerPlace>
      {question && <RestartQuestion {...question} />}
    </>
  );
}

function useSyncBanner(): ReactElement | null {
  const account = useAccount();
  const session = useStreamValue('session', {}, account);
  const lost = session?.sync === 'offline';
  const busy = !lost && session?.refused === true;
  // One banner for both: it stays when the one turns into the other.
  const shown = useDownForAWhile(lost || busy, busy);
  // What the account's stream last said is not current while the page
  // cannot reach the Dirac server that runs it.
  // Unless it ends to come back, which the page says itself.
  const restart = useAppRestart();
  const serverLost = useDownForAWhile(
    useServerLost() && (!restart || restart === 'late'),
    false,
    HIDE_AFTER_MS
  );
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
          : 'Lost connection to the Dirac server. Reconnecting…'}
      </TopBanner>
    );
  }

  if (shown && busy) {
    // Connected, and nothing is held back in the app: only said.
    return (
      <TopBanner variant="Warning" data-testid="homeserver-busy">
        Your homeserver isn’t responding as expected. Dirac will keep trying.
      </TopBanner>
    );
  }
  if (shown && lost) {
    return session.unreachable ? (
      <TopBanner variant="Critical">{unreachableText(session.unreachable)}</TopBanner>
    ) : (
      <TopBanner variant="Warning">Connection lost. Reconnecting…</TopBanner>
    );
  }
  return silent.length > 0 ? notLoaded : null;
}

/**
 * A banner while the homeserver cannot be reached, or has not answered
 * normally for a minute.
 */
export function SyncStatus() {
  return <TopBannerPlace>{useSyncBanner()}</TopBannerPlace>;
}

/**
 * Says once that a reaction, a deletion or a vote was dropped: under the
 * message it was for, or in a notice if that is not on the screen or has no
 * place for it.
 */
export function DroppedSendNotice() {
  const account = useAccount();
  const signIn = useSignIn();
  const dropped = useStreamValue('session', {}, account)?.dropped;
  const report = useContext(ReadFailuresContext);
  const setHere = useSetAtom(droppedHereAtom);
  // The first one waiting for its row, and until when: others that come
  // meanwhile do not make it wait longer.
  const waiting = useRef<{ id: number; until: number }>(undefined);
  useEffect(() => {
    const own = signIn ?? account;
    const fresh = untold(own, dropped ?? []);
    if (fresh.length === 0) return undefined;
    if (waiting.current?.id !== fresh[0].id) {
      waiting.current = { id: fresh[0].id, until: performance.now() + ROW_BACK_WITHIN_MS };
    }
    const { until } = waiting.current;
    let timer: number | undefined;
    const tell = () => {
      const where = whereToTell(fresh, droppedPlaceOf, performance.now() >= until);
      if (!where) {
        timer = window.setTimeout(tell, 50);
        return;
      }
      const { here, elsewhere } = where;
      if (here.length > 0) {
        setHere((shown) => [...shown, ...here.map((send) => ({ ...send, signIn: own }))]);
      }
      elsewhere.forEach((send) =>
        report(`dropped-${send.what}`, { message: droppedText(send, false) })
      );
      markTold(own, fresh);
    };
    tell();
    return () => window.clearTimeout(timer);
  }, [account, signIn, dropped, report, setHere]);
  return null;
}
