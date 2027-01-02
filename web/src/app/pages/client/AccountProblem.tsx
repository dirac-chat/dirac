import React, { type ReactNode, useCallback, useState } from 'react';
import { Box, Button, Spinner, Text, color, config } from 'folds';
import { useLocation, useNavigate } from 'react-router-dom';
import type { AccountSummary, DeletionState } from '../../../backend/protocol.gen';
import { useAppBackend } from '../../components/BackendLoader';
import { Question } from '../../features/preferences/Question';
import { stepOfAnswer } from '../../features/preferences/account/deletion';
import {
  DeletionNotKnown,
  RemoveFailedText,
  type SessionSince,
  unresolvedDeletion,
} from '../../features/preferences/account/DeletionNotKnown';
import { AsyncStatus, useAsyncCallback } from '../../hooks/useAsyncCallback';
import { ACT, MeantPresses } from '../../hooks/useMeantPress';
import {
  type ClientConfig,
  clientListedServer,
  useClientConfig,
} from '../../hooks/useClientConfig';
import { accountOpening } from '../../state/backend';
import { useSetting, useTimeZone } from '../../state/preferences';
import { removeAccount } from '../../utils/accountRemoval';
import { anyUnsent } from '../../utils/anyUnsent';
import { clearCacheAndReload } from '../../utils/clearCache';
import { getMxIdLocalPart, getMxIdServer } from '../../utils/matrix';
import { sessionEndedReason } from '../../utils/sessionEndedReason';
import { getAddAccountViewPath, getRecoveryLoginPath } from '../auth/addAccountPath';

const reasonOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** Something a card does at a press: whether it runs, and why the last try failed. */
const useStep = (run: () => Promise<void>) => {
  const [state, start] = useAsyncCallback<void, unknown, []>(run);
  return {
    busy: state.status === AsyncStatus.Loading,
    problem: state.status === AsyncStatus.Error ? reasonOf(state.error) : undefined,
    start: () => {
      start().catch(() => undefined);
    },
  };
};

type CardButtonProps = {
  children: string;
  variant?: 'Primary' | 'Secondary' | 'Critical';
  fill?: 'Solid' | 'Soft';
  busy?: boolean;
  /** It does something for good at once: see `useMeantPress`. */
  acts?: boolean;
  onClick: () => void;
};

function CardButton({
  children,
  variant = 'Primary',
  fill = 'Solid',
  busy = false,
  acts,
  onClick,
}: CardButtonProps) {
  return (
    <Button
      variant={variant}
      fill={fill}
      onClick={onClick}
      disabled={busy}
      before={busy ? <Spinner size="100" variant={variant} fill={fill} /> : undefined}
      {...(acts ? ACT : undefined)}
    >
      <Text as="span" size="B400">
        {children}
      </Text>
    </Button>
  );
}

function Failure({ children }: { children: ReactNode }) {
  return (
    <Text size="T300" style={{ color: color.Critical.Main }} role="alert">
      {children}
    </Text>
  );
}

function Card({ children, ...rest }: { children: ReactNode; 'data-testid': string }) {
  return (
    <Box {...rest} style={{ padding: config.space.S400 }} direction="Column" gap="400">
      {children}
    </Box>
  );
}

const nameOf = ({ userId, account }: AccountSummary): string => userId ?? account;

/** The server to sign in at again: by its name where the app offers it, else as it was reached. */
const serverOf = ({ userId, homeserver }: AccountSummary, config: ClientConfig) => {
  const name = userId && getMxIdServer(userId);
  return (name && clientListedServer(config, name) ? name : homeserver) ?? name ?? '';
};

const sinceOf = ({ attention, phase }: AccountSummary): SessionSince => {
  if (attention === 'softLogout') return 'expired';
  if (attention === 'loggedOut') return 'ended';
  return attention === 'startFailed' || phase === 'failed' ? 'startFailed' : 'ended';
};

/** What happened to a session, as the first line of its card. */
const ENDED: Record<Exclude<SessionSince, 'working'>, (who: string) => string> = {
  ended: (who) => `You’ve been signed out of ${who} on this device.`,
  expired: (who) => `Your session for ${who} has expired.`,
  startFailed: (who) => `Dirac couldn’t open the data for ${who} on this device.`,
};

function Reason({ summary }: { summary: AccountSummary }) {
  const [clock24] = useSetting('clock24');
  const [dateFormat] = useSetting('dateFormat');
  const reason = sessionEndedReason(summary.whyEnded, clock24, dateFormat, useTimeZone());
  if (!reason) return null;
  return (
    <Text size="T300" data-testid="session-ended-reason">
      {reason}
    </Text>
  );
}

type ProblemProps = { summary: AccountSummary; signIn: string | undefined };

/** A session that is over. Nothing of the account goes before the person says so. */
function SessionEnded({ summary, signIn }: ProblemProps) {
  const backend = useAppBackend();
  const clientConfig = useClientConfig();
  const navigate = useNavigate();
  const location = useLocation();
  const { account, slot, deletion } = summary;
  const who = nameOf(summary);
  const unresolved = unresolvedDeletion(deletion);
  const since = sinceOf(summary);
  const removal = useStep(
    useCallback(
      () =>
        removeAccount(backend, account, { signIn, ended: true, deletionAcknowledged: unresolved }),
      [backend, account, signIn, unresolved]
    )
  );
  const removalProblem =
    removal.problem && `Couldn’t remove the account from this device. ${removal.problem}`;
  const [asking, setAsking] = useState(false);
  const { start: remove } = removal;
  const press = useStep(
    useCallback(async () => {
      if (await anyUnsent(backend.client, account, signIn)) setAsking(true);
      else remove();
    }, [backend, account, signIn, remove])
  );

  const signInAgain = () => {
    const server = serverOf(summary, clientConfig);
    const username = getMxIdLocalPart(who);
    const page = getAddAccountViewPath(location, 'login', server, username ? { username } : {});
    const [pathname, search = ''] = page.split('?');
    const recovery = { slot, ...(signIn === undefined ? {} : { signIn }) };
    navigate(getRecoveryLoginPath({ pathname, search, hash: '' }, recovery));
  };

  return (
    <Card data-testid="session-ended" data-deletion={deletion}>
      {unresolved ? (
        <DeletionNotKnown who={who} page={deletion === 'onProviderPage'} since={since} />
      ) : (
        <>
          <Text>{`${ENDED[since as 'ended'](who)} Sign in again to continue.`}</Text>
          <Reason summary={summary} />
        </>
      )}
      {removalProblem && !asking && <Failure>{removalProblem}</Failure>}
      <CardButton onClick={signInAgain}>Sign In Again</CardButton>
      {/* The session can end at any time: the card comes where the chat was. */}
      <MeantPresses comes offered="remove">
        <CardButton
          acts
          variant={unresolved ? 'Critical' : 'Secondary'}
          fill="Soft"
          busy={press.busy || removal.busy}
          onClick={press.start}
        >
          Remove from This Device
        </CardButton>
      </MeantPresses>
      {asking && (
        <Question
          title="Remove Account from This Device?"
          act="Remove from This Device"
          doing={{ busy: removal.busy, problem: removalProblem }}
          onAct={remove}
          onClose={() => setAsking(false)}
          aboveClient
        >
          You’ll permanently lose any unsent messages, attachments, and edits for this account. To
          send them, cancel and sign in again.
        </Question>
      )}
    </Card>
  );
}

/** A sign-out that goes on, or that stopped before all of it was gone. */
function SigningOut({ summary, signIn }: ProblemProps) {
  const backend = useAppBackend();
  const { account, deletion, cleaning } = summary;
  const who = nameOf(summary);
  const unresolved = unresolvedDeletion(deletion);
  const finish = useStep(
    useCallback(
      () => removeAccount(backend, account, { signIn, deletionAcknowledged: unresolved }),
      [backend, account, signIn, unresolved]
    )
  );
  const running = cleaning?.running ?? false;
  return (
    <Card data-testid="teardown-unfinished">
      {unresolved && !running && (
        <DeletionNotKnown who={who} page={deletion === 'onProviderPage'} since={sinceOf(summary)} />
      )}
      <Text>
        {running
          ? `Signing out ${who}…`
          : `Couldn’t finish signing out ${who}. Some data is still on this device.`}
      </Text>
      {finish.problem && !running && <Failure>{finish.problem}</Failure>}
      <CardButton busy={running || finish.busy} onClick={finish.start}>
        Finish Signing Out
      </CardButton>
    </Card>
  );
}

/** An account that its homeserver deleted, on its way off this device. */
function Deleted({ summary, signIn }: ProblemProps) {
  const { client } = useAppBackend();
  const { account, cleaning, attention } = summary;
  const who = nameOf(summary);
  const [failed, setFailed] = useState<{ error?: string; unrecorded: boolean }>();
  const retry = useStep(
    useCallback(async () => {
      const answer = await client.request('account.finishDeletion', {}, account, { signIn });
      const step = stepOfAnswer(answer);
      setFailed(
        step.t === 'unrecorded' || step.t === 'stopped'
          ? { error: step.error, unrecorded: step.t === 'unrecorded' }
          : undefined
      );
    }, [client, account, signIn])
  );
  const stopped = attention === 'teardownUnfinished' || cleaning?.running === false;
  const reason = retry.problem ?? failed?.error;
  return (
    <Card data-testid="account-deleted">
      {(stopped || failed || retry.problem) && !retry.busy ? (
        <>
          <RemoveFailedText
            who={who}
            error={reason ? { message: reason } : undefined}
            unrecorded={failed?.unrecorded ?? false}
          />
          <CardButton onClick={retry.start}>Try Again</CardButton>
        </>
      ) : (
        <Box gap="300" alignItems="Center" role="status">
          <Spinner variant="Secondary" size="200" />
          <Text>{`Your homeserver deleted ${who}. Removing its data from this device…`}</Text>
        </Box>
      )}
    </Card>
  );
}

/** A cache that was to be cleared and is so in part. */
function ClearUnfinished({ summary, signIn }: ProblemProps) {
  const { client } = useAppBackend();
  const { account } = summary;
  const again = useStep(
    useCallback(
      () => clearCacheAndReload(client, account, undefined, signIn),
      [client, account, signIn]
    )
  );
  return (
    <Card data-testid="clear-unfinished">
      <Text>
        {`Dirac couldn’t finish clearing the cache for ${nameOf(
          summary
        )}. Your session, keys and unsent messages are still on this device.`}
      </Text>
      {again.problem && <Failure>{`Could not clear the cache: ${again.problem}`}</Failure>}
      <CardButton busy={again.busy} onClick={again.start}>
        Try Again
      </CardButton>
    </Card>
  );
}

/** Whether an account that cannot be opened has something to say, and to ask. */
export const hasProblem = (summary: AccountSummary): boolean =>
  !['ready', 'waiting'].includes(accountOpening(summary));

const isDeleted = ({ cleaning, deletion }: AccountSummary): boolean =>
  !!cleaning?.deleted || deletion === ('confirmed' satisfies DeletionState);

/** Why an account cannot be opened, and what can be done about it. */
export function AccountProblem({ summary, signIn }: ProblemProps) {
  switch (accountOpening(summary)) {
    case 'signingOut':
      return isDeleted(summary) ? (
        <Deleted summary={summary} signIn={signIn} />
      ) : (
        <SigningOut summary={summary} signIn={signIn} />
      );
    case 'clearUnfinished':
      return <ClearUnfinished summary={summary} signIn={signIn} />;
    case 'sessionEnded':
      return <SessionEnded summary={summary} signIn={signIn} />;
    default:
      return null;
  }
}
