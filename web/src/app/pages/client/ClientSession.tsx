import React, {
  ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Dialog, Icons, Overlay, OverlayBackdrop, Text, color } from 'folds';
import type { AccountSummary } from '../../../backend/protocol.gen';
import {
  AccountProvider,
  useReplica,
  useStreamError,
  useStreamSize,
  useStreamStatus,
  useStreamValue,
} from '../../../backend/hooks';
import { useAppBackend } from '../../components/BackendLoader';
import { DialogTrap } from '../../components/DialogTrap';
import { LogoutDialog } from '../../components/LogoutDialog';
import { OverlayCenter } from '../../components/OverlayCenter';
import { SplashLoading, SplashScreen } from '../../components/splash-screen';
import { unresolvedDeletion } from '../../features/preferences/account/DeletionNotKnown';
import { Option, OptionGroup, OptionsButton } from '../../features/space-rooms/Options';
import { useListsKnown } from '../../hooks/useListsKnown';
import { MediaClientProvider } from '../../hooks/useMediaClient';
import { roomsOnHand } from '../../hooks/useSwitchAccount';
import { openMessageCache } from '../../plugins/message-cache';
import { accountOpening } from '../../state/backend';
import { useFirstViewWaits } from '../../state/preferences';
import { removeAccount } from '../../utils/accountRemoval';
import { clearCacheAndReload } from '../../utils/clearCache';
import { type MediaClient, makeMediaClient } from '../../utils/media/mediaClient';
import { AccountProblem, hasProblem } from './AccountProblem';
import { useKeptPlace } from './useOpenAccount';
import * as css from './ClientSession.css';

type SessionProps = {
  summary: AccountSummary;
  /** The sign-in it shows, also while the account starts again and names none. */
  signIn: string | undefined;
};

/** The splash while the account starts, with ways out of a start that does not end. */
function Starting({ summary, signIn, media }: SessionProps & { media?: MediaClient }) {
  const backend = useAppBackend();
  const { account } = summary;
  const [failure, setFailure] = useState<{ what: string; signOut: boolean }>();
  const [asking, setAsking] = useState(false);

  const clear = useCallback(() => {
    setFailure(undefined);
    clearCacheAndReload(backend.client, account, media, signIn).catch((error: Error) =>
      setFailure({ what: `Could not clear the cache: ${error.message}`, signOut: false })
    );
  }, [backend, account, media, signIn]);
  // Whether the homeserver deleted the account is not known: that is said first.
  const unresolved = unresolvedDeletion(summary.deletion);
  const signOut = useCallback(() => {
    setFailure(undefined);
    if (unresolved) {
      setAsking(true);
      return;
    }
    removeAccount(backend, account, { signIn }).catch((error: Error) =>
      setFailure({
        what: `Still signed in: signing out failed. ${error.message}`,
        signOut: true,
      })
    );
  }, [backend, account, signIn, unresolved]);

  return (
    <>
      <SplashLoading>
        {failure && (
          <Text
            size="T300"
            align="Center"
            style={{ color: color.Critical.Main }}
            role="alert"
            data-testid={failure.signOut ? 'sign-out-failed' : undefined}
          >
            {failure.what}
          </Text>
        )}
      </SplashLoading>
      <div className={css.Options}>
        <OptionsButton label="Options" size="medium">
          {(then) => (
            <OptionGroup>
              <Option icon={Icons.Reload} onClick={then(clear)}>
                Clear Cache and Reload
              </Option>
              <Option icon={Icons.ArrowGoRight} critical onClick={then(signOut)}>
                Log Out
              </Option>
            </OptionGroup>
          )}
        </OptionsButton>
      </div>
      {asking && (
        <Overlay open backdrop={<OverlayBackdrop />}>
          <OverlayCenter>
            <DialogTrap requestClose={() => setAsking(false)}>
              <LogoutDialog handleClose={() => setAsking(false)} />
            </DialogTrap>
          </OverlayCenter>
        </Overlay>
      )}
    </>
  );
}

function Problem(props: SessionProps) {
  return (
    <SplashScreen>
      <Dialog>
        <AccountProblem {...props} />
      </Dialog>
    </SplashScreen>
  );
}

/**
 * Whether there is enough of the account to show: what an earlier start left
 * at once, and after a first sign-in what the homeserver answers first.
 */
const useAnswered = (account: string): boolean => {
  const session = useStreamValue('session', {}, account);
  const rooms = useStreamStatus('rooms', {}, account);
  const count = useStreamSize('rooms', {}, account);
  const error = useStreamError('rooms', {}, account);
  const listsKnown = useListsKnown(account);
  const answered =
    !!session?.homeserver &&
    roomsOnHand(rooms, count, error) &&
    listsKnown &&
    (session.roomListLoaded || count > 0);
  const waits = useFirstViewWaits(account, answered);
  return answered && !waits;
};

/** `restarting`: it was shown, and the account starts anew since. */
type View = 'starting' | 'shown' | 'restarting';

const viewAfter = (view: View, running: boolean, answered: boolean): View => {
  if (!running) return view === 'starting' ? 'starting' : 'restarting';
  return answered ? 'shown' : view;
};

/** The streams of an account end for good as it stops: they open again once it runs. */
const useStreamsAgain = (account: string, signIn: string | undefined, running: boolean) => {
  const replica = useReplica();
  const stopped = useRef(false);
  useEffect(() => {
    if (running && stopped.current) replica.reopen(account, signIn);
    stopped.current = !running;
  }, [replica, account, signIn, running]);
};

function RunningSession({ summary, signIn, children }: SessionProps & { children: ReactNode }) {
  const { account, slot } = summary;
  const answered = useAnswered(account);
  const [last, setView] = useState<View>('starting');
  const running = accountOpening(summary) === 'ready';
  const view = viewAfter(last, running, answered);
  if (view !== last) setView(view);
  useStreamsAgain(account, signIn, running);

  // An account that starts again may not say where its homeserver is.
  const homeserver = useRef(summary.homeserver);
  homeserver.current =
    useStreamValue('session', {}, account)?.homeserver ?? summary.homeserver ?? homeserver.current;
  const base = homeserver.current;
  const media = useMemo(
    () => (base ? makeMediaClient(base, account, slot, signIn) : undefined),
    [base, account, slot, signIn]
  );

  const shown = view === 'shown';
  useKeptPlace(account, signIn, shown);
  useLayoutEffect(() => {
    if (shown) openMessageCache();
  }, [shown]);

  const waiting = hasProblem(summary) ? (
    <Problem summary={summary} signIn={signIn} />
  ) : (
    <Starting summary={summary} signIn={signIn} media={media} />
  );
  if (view === 'starting' || !media) return waiting;
  return (
    <MediaClientProvider value={media}>
      {/* What is open and typed in it is there again once the account is. */}
      <div className={css.Client} inert={!shown}>
        {children}
      </div>
      {!shown && (
        <div className={css.Cover} data-testid="client-restarting">
          {waiting}
        </div>
      )}
    </MediaClientProvider>
  );
}

/**
 * The client of one sign-in of an account, once it can be shown: the splash
 * before, and a card in its place while something keeps it from opening.
 */
export function ClientSession({
  summary,
  signIn,
  children,
}: SessionProps & { children: ReactNode }) {
  const opening = accountOpening(summary);
  const over = opening === 'sessionEnded' || opening === 'signingOut';
  return (
    <AccountProvider account={summary.account} signIn={signIn}>
      {over ? (
        <Problem summary={summary} signIn={signIn} />
      ) : (
        <RunningSession summary={summary} signIn={signIn}>
          {children}
        </RunningSession>
      )}
    </AccountProvider>
  );
}
