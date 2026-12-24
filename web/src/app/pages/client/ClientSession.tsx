import React, { ReactNode, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Dialog, Icons, Text, color, config } from 'folds';
import type { AccountSummary } from '../../../backend/protocol.gen';
import {
  AccountProvider,
  useStreamSize,
  useStreamStatus,
  useStreamValue,
} from '../../../backend/hooks';
import { useAppBackend } from '../../components/BackendLoader';
import { SplashLoading, SplashScreen } from '../../components/splash-screen';
import { Option, OptionGroup, OptionsButton } from '../../features/space-rooms/Options';
import { useListsKnown } from '../../hooks/useListsKnown';
import { MediaClientProvider } from '../../hooks/useMediaClient';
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

  const clear = useCallback(() => {
    setFailure(undefined);
    clearCacheAndReload(backend.client, account, media, signIn).catch((error: Error) =>
      setFailure({ what: `Could not clear the cache: ${error.message}`, signOut: false })
    );
  }, [backend, account, media, signIn]);
  const signOut = useCallback(() => {
    setFailure(undefined);
    removeAccount(backend, account, { signIn }).catch((error: Error) =>
      setFailure({
        what: `Still signed in: signing out failed. ${error.message}`,
        signOut: true,
      })
    );
  }, [backend, account, signIn]);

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
        <OptionsButton label="Options" size="large">
          {(then) => (
            <OptionGroup>
              <Option icon={Icons.Reload} onClick={then(clear)}>
                Clear Cache and Reload
              </Option>
              <Option icon={Icons.ArrowGoRight} critical onClick={then(signOut)}>
                Logout
              </Option>
            </OptionGroup>
          )}
        </OptionsButton>
      </div>
    </>
  );
}

function Problem(props: SessionProps) {
  return (
    <SplashScreen>
      <Dialog style={{ maxWidth: config.size.ModalWidth300 }}>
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
  const some = useStreamSize('rooms', {}, account) > 0;
  const listsKnown = useListsKnown(account);
  const answered =
    !!session?.homeserver && rooms !== 'loading' && listsKnown && (session.roomListLoaded || some);
  const waits = useFirstViewWaits(account, answered);
  return answered && !waits;
};

/** `restarting`: it was shown, and the account starts anew since. */
type View = 'starting' | 'shown' | 'restarting';

const viewAfter = (view: View, running: boolean, answered: boolean): View => {
  if (!running) return view === 'starting' ? 'starting' : 'restarting';
  return answered ? 'shown' : view;
};

function RunningSession({ summary, signIn, children }: SessionProps & { children: ReactNode }) {
  const { account, slot } = summary;
  const answered = useAnswered(account);
  const [last, setView] = useState<View>('starting');
  const view = viewAfter(last, accountOpening(summary) === 'ready', answered);
  if (view !== last) setView(view);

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
