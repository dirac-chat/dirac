import React, { useCallback, useState } from 'react';
import { Box, Button, Checkbox, Icons, Spinner, Text, color } from 'folds';
import { SequenceCard } from '../../../components/sequence-card';
import { SequenceCardStyle } from '../styles.css';
import { SettingTile } from '../../../components/setting-tile';
import { RecoveryDialog } from '../../recovery/RecoveryDialogs';
import { Actions, pageFill } from '../../../components/PhonePage';
import { UiaStep, useUia } from '../../../components/uia';
import { useAccount, useCommand, useSignIn, useStreamItems } from '../../../../backend/hooks';
import { BackendError } from '../../../../backend/client';
import type {
  AccountManagement,
  Deactivated,
  DeletionLook,
} from '../../../../backend/protocol.gen';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { getMxIdServer } from '../../../utils/matrix';
import { openExternalUrl } from '../../../utils/desktop';
import { DeletionNotKnown, RemoveFailedText, unresolvedDeletion } from './DeletionNotKnown';
import { Outcome, openProviderPage, outcomeOf } from './deletionOutcome';

/** What happens to the account's data, on Dirac's public pages. */
export const DELETION_URL = 'https://app.dirac.chat/delete-account.html';

/** A deletion of the same sign-in is under way already, in another window. */
const underWay = (error: unknown): boolean =>
  error instanceof BackendError && error.code === 'conflict';

const errorText = (error: unknown): string =>
  (error instanceof Error &&
    error.message.replace(/^(closing the account|recording the deletion): /, '')) ||
  'Unexpected error';

function Failure({ text }: { text: string | undefined }) {
  if (!text) return null;
  return (
    <Text size="T300" style={{ color: color.Critical.Main }} data-testid="delete-account-failure">
      <b>{text}</b>
    </Text>
  );
}

/**
 * The browser suite captures the screen of an answer it cannot bring about
 * (a removal that could not be recorded) with a stand-in, in a development
 * build only.
 */
const testAnswer = (answer: Deactivated | undefined): Deactivated | undefined => {
  if (!import.meta.env?.DEV) return answer;
  const standIn = (globalThis as { diracTestDeletionAnswer?: Deactivated }).diracTestDeletionAnswer;
  return answer && standIn ? standIn : answer;
};

/** The first sentence of every way to delete. */
function ForGood({ userId }: { userId: string }) {
  return (
    <Text size="T300">
      <b>{userId}</b> will be deleted on its homeserver, for good. It leaves all rooms, every device
      is signed out, and nobody can use this Matrix ID again.
    </Text>
  );
}

function DataLink() {
  return (
    <Text size="T300">
      <a href={DELETION_URL} rel="noreferrer noopener" target="_blank">
        What happens to my data
      </a>
    </Text>
  );
}

/** The words for a deletion whose answer never came, by what Dirac found after. */
function NotKnownText({ look, who }: { look: DeletionLook | 'unchecked'; who: string }) {
  if (look === 'sessionEnded') return <DeletionNotKnown who={who} since="ended" />;
  // Unchecked: nothing was looked at since (the record of an earlier try).
  let found = look === 'unchecked' ? '' : ' Dirac could not reach your homeserver to look.';
  if (look === 'open') {
    found =
      ' When Dirac looked right after, the account was still there, but your homeserver may still be working on the request.';
  } else if (look === 'underWay') {
    found = " Dirac is still waiting for your homeserver's answer.";
  }
  return (
    <Box direction="Column" gap="200" data-testid="delete-account-not-known">
      <Text size="T300">
        <b>{`Dirac does not know whether ${who} was deleted.`}</b>
      </Text>
      <Text size="T300">{`The answer got lost.${found}`}</Text>
      <Text size="T300">Nothing was removed from this device.</Text>
    </Box>
  );
}

type DeleteAccountDialogProps = {
  onClose: () => void;
};
/**
 * Deletes the account shown, for good: on its homeserver, which may ask who
 * is there first, or on the page of the provider that manages its accounts.
 * The backend records the deletion, bound to this sign-in, before it asks,
 * and removes the account from this device by itself once the homeserver
 * confirmed; the dialog keeps nothing of it, and shows what the account's
 * summary says (`deletion`) beside the answer it got. The backend notes the
 * deletion to tell with the removal, and every page tells it once the
 * account left the list (`state/backend`).
 */
function DeleteAccountDialog({ onClose }: DeleteAccountDialogProps) {
  const command = useCommand();
  const account = useAccount();
  const signIn = useSignIn();
  const server = getMxIdServer(account) ?? 'your homeserver';
  const summary = useStreamItems('accounts', {}, undefined).find(
    (one) => one.account === account && one.signIn === signIn
  );
  const recorded = summary?.deletion;
  const [erase, setErase] = useState(false);
  const [again, setAgain] = useState(false);
  // The last clear answer of the dialog's own commands.
  const [shown, setShown] = useState<Outcome>();
  const { question, run } = useUia();

  // Where the homeserver has no such request, the page of the provider
  // that manages its accounts.
  const [management, readManagement] = useAsyncCallback<AccountManagement, unknown, []>(
    useCallback(async () => {
      const read = await command('devices.accountManagement', { deviceIds: [] });
      if (read.unreachable) throw new Error('unreachable');
      return read;
    }, [command])
  );

  const [deletion, deleteAccount] = useAsyncCallback<Outcome, unknown, []>(
    useCallback(async () => {
      setAgain(false);
      setShown(undefined);
      const answer = testAnswer(
        await run((onAsk) => command('account.deactivate', { erase }, { onAsk }))
      );
      const outcome = outcomeOf(answer);
      setShown(outcome);
      if (outcome.t === 'notOffered') readManagement().catch(() => undefined);
      return outcome;
    }, [run, command, erase, readManagement])
  );

  const [check, checkAgain] = useAsyncCallback<Outcome, unknown, []>(
    useCallback(async () => {
      const look = await command('account.deletionCheck', {}).catch(() => 'unreachable' as const);
      const outcome: Outcome = look === 'deleted' ? { t: 'deleted' } : { t: 'unknown', look };
      setShown(outcome);
      return outcome;
    }, [command])
  );

  const [finishing, finishDeletion] = useAsyncCallback<Outcome, unknown, []>(
    useCallback(async () => {
      const outcome = outcomeOf(await command('account.finishDeletion', {}));
      setShown(outcome);
      return outcome;
    }, [command])
  );

  const [pageOpened, setPageOpened] = useState(false);
  const [pageFailed, setPageFailed] = useState<string>();
  const openPage = async (url: string) => {
    setPageFailed(undefined);
    if (signIn === undefined) return;
    const opened = await openProviderPage(command, signIn, url, openExternalUrl);
    if (opened === true) setPageOpened(true);
    else if (opened !== false) setPageFailed(errorText(opened.failed));
  };

  let failed: unknown;
  if (finishing.status === AsyncStatus.Error) failed = finishing.error;
  else if (deletion.status === AsyncStatus.Error) failed = deletion.error;

  // What the record says decides, beside a clear answer this dialog got.
  let outcome: Outcome | undefined = shown;
  if (!again && (outcome === undefined || outcome.t === 'gaveUp')) {
    if (recorded === 'confirmed') outcome = { t: 'unrecorded' };
    else if (unresolvedDeletion(recorded) && recorded !== 'onProviderPage') {
      outcome = { t: 'unknown', look: recorded === 'underWay' ? 'underWay' : 'unchecked' };
    }
  }
  if (!again && deletion.status === AsyncStatus.Error && !underWay(failed)) {
    // No answer that says anything; the record says whether one was sent.
    if (recorded === 'confirmed') outcome = { t: 'unrecorded' };
    else if (unresolvedDeletion(recorded)) {
      outcome = { t: 'unknown', look: recorded === 'underWay' ? 'underWay' : 'unchecked' };
    }
  }

  const busy = deletion.status === AsyncStatus.Loading || finishing.status === AsyncStatus.Loading;
  const close = () => {
    // Closing while the homeserver asks gives up, and the account stays.
    if (question && !question.busy) {
      question.answer(null);
      return;
    }
    if (!busy) onClose();
  };

  if (question) {
    return (
      <RecoveryDialog
        title="Confirm It Is You"
        onClose={close}
        testId="delete-account-dialog"
        phase={question.stage?.fallback ? 'confirm' : 'password'}
        icon={Icons.Delete}
        tone="Critical"
      >
        <UiaStep question={question} action="deletes your account" submit="Delete Account" />
      </RecoveryDialog>
    );
  }

  if (outcome?.t === 'refused') {
    return (
      <RecoveryDialog
        title="Delete Account"
        onClose={close}
        testId="delete-account-dialog"
        phase="refused"
        icon={Icons.Delete}
        tone="Critical"
      >
        <Box className={pageFill} direction="Column" gap="400">
          <Box direction="Column" gap="200" data-testid="delete-account-refused">
            <Text size="T300">
              <b>Your homeserver refused to delete the account.</b>
            </Text>
            <Text size="T300">It still worked when Dirac checked.</Text>
            <Text size="T300">{`Your homeserver said: ${outcome.reason}`}</Text>
          </Box>
          <Actions>
            <Button
              variant="Critical"
              fill="Soft"
              onClick={() => {
                setShown(undefined);
                setAgain(true);
              }}
            >
              <Text size="B400">Ask Again</Text>
            </Button>
          </Actions>
        </Box>
      </RecoveryDialog>
    );
  }

  if (outcome?.t === 'unknown') {
    const checking = check.status === AsyncStatus.Loading;
    return (
      <RecoveryDialog
        title="Delete Account"
        onClose={close}
        testId="delete-account-dialog"
        phase={`unknown-${outcome.look}`}
        icon={Icons.Delete}
        tone="Critical"
      >
        <Box className={pageFill} direction="Column" gap="400">
          <NotKnownText look={outcome.look} who={account} />
          {outcome.look !== 'sessionEnded' && (
            <Actions>
              <Button
                variant="Secondary"
                fill="Soft"
                disabled={checking}
                onClick={() => checkAgain().catch(() => undefined)}
                before={checking && <Spinner size="200" variant="Secondary" fill="Soft" />}
              >
                <Text size="B400">Check Again</Text>
              </Button>
              {outcome.look !== 'underWay' && (
                <Button
                  variant="Critical"
                  fill="Soft"
                  onClick={() => {
                    setShown(undefined);
                    setAgain(true);
                  }}
                >
                  <Text size="B400">Ask Again</Text>
                </Button>
              )}
            </Actions>
          )}
        </Box>
      </RecoveryDialog>
    );
  }

  if (outcome?.t === 'deleted' || outcome?.t === 'unrecorded' || outcome?.t === 'replaced') {
    let body = (
      <Box gap="300" alignItems="Center">
        <Spinner size="200" variant="Secondary" />
        <Text size="T300">{`Your homeserver deleted ${account}. Removing it from this device…`}</Text>
      </Box>
    );
    if (outcome.t === 'replaced') {
      body = (
        <Text size="T300" data-testid="delete-account-replaced">
          {`Your homeserver deleted ${account}. This device had signed in to it again meanwhile; that sign-in stays until the homeserver ends it.`}
        </Text>
      );
    } else if (outcome.t === 'unrecorded') {
      body = (
        <Box className={pageFill} direction="Column" gap="400">
          <RemoveFailedText who={account} error={failed ?? outcome.error} unrecorded />
          <Actions>
            <Button
              variant="Critical"
              disabled={busy}
              onClick={() => finishDeletion().catch(() => undefined)}
              before={busy && <Spinner size="200" variant="Critical" fill="Solid" />}
            >
              <Text size="B400">Try Again</Text>
            </Button>
          </Actions>
        </Box>
      );
    }
    return (
      <RecoveryDialog
        title="Delete Account"
        onClose={outcome.t === 'deleted' ? undefined : close}
        testId="delete-account-dialog"
        phase={outcome.t === 'deleted' ? 'closed' : outcome.t}
        icon={Icons.Delete}
        tone="Critical"
      >
        {body}
      </RecoveryDialog>
    );
  }

  const elsewhere = outcome?.t === 'notOffered';
  const reading =
    elsewhere &&
    (management.status === AsyncStatus.Loading || management.status === AsyncStatus.Idle);
  const pages = management.status === AsyncStatus.Success ? management.data : undefined;
  const providerPage = pages?.deactivate ?? pages?.account;
  const provider = providerPage ? new URL(providerPage).host : undefined;
  let phase = 'confirm';
  if (elsewhere) {
    if (reading) phase = 'reading';
    else if (management.status === AsyncStatus.Error) phase = 'read-failed';
    else if (provider) phase = pageOpened ? 'page-opened' : 'page';
    else phase = 'not-offered';
  }

  let failure: string | undefined;
  if (deletion.status === AsyncStatus.Error) {
    if (underWay(failed)) {
      failure =
        'A deletion of this account is under way in another window of Dirac. Wait for its answer there.';
    } else {
      // Nothing is said of the account: only of what went wrong.
      failure = `${errorText(failed)}.`;
    }
  }

  return (
    <RecoveryDialog
      title="Delete Account"
      onClose={close}
      testId="delete-account-dialog"
      phase={phase}
      icon={Icons.Delete}
      tone="Critical"
    >
      <Box className={pageFill} direction="Column" gap="400">
        {reading && <Spinner size="400" variant="Secondary" />}
        {phase === 'read-failed' && (
          <>
            <Failure text="Your homeserver does not delete accounts through apps, and Dirac could not reach it to find out where it does. Nothing was changed." />
            <Actions>
              <Button
                variant="Secondary"
                fill="Soft"
                onClick={() => readManagement().catch(() => undefined)}
              >
                <Text size="B400">Try Again</Text>
              </Button>
            </Actions>
          </>
        )}
        {phase === 'confirm' && (
          <>
            <ForGood userId={account} />
            <Text size="T300">Messages you sent stay with the people who received them.</Text>
            <Text size="T300">
              Dirac then removes the account&apos;s messages and keys from this device.
            </Text>
            <Box as="label" gap="300" alignItems="Start">
              <Box shrink="No" style={{ paddingTop: 2 }}>
                <Checkbox
                  checked={erase}
                  onClick={() => setErase(!erase)}
                  readOnly
                  size="50"
                  variant="Critical"
                  disabled={busy}
                  aria-label="Also ask to erase my messages"
                  data-testid="delete-account-erase"
                />
              </Box>
              <Box direction="Column" gap="100">
                <Text size="T300">
                  <b>Also ask to erase my messages</b>
                </Text>
                <Text size="T200" priority="300">
                  People who join later no longer see them, if your homeserver supports it.
                </Text>
              </Box>
            </Box>
            <DataLink />
            <Failure text={failure} />
            <Actions>
              <Button
                variant="Critical"
                disabled={busy}
                onClick={() => deleteAccount().catch(() => undefined)}
                before={busy && <Spinner size="200" variant="Critical" fill="Solid" />}
              >
                <Text size="B400">Delete Account</Text>
              </Button>
            </Actions>
          </>
        )}
        {phase === 'not-offered' && (
          <Text size="T300" data-testid="delete-account-not-offered">
            Your homeserver, {server}, does not delete accounts through apps, and names no page
            where it does. Ask the people who run it to delete <b>{account}</b>. Nothing was
            changed.
          </Text>
        )}
        {(phase === 'page' || phase === 'page-opened') && providerPage && provider && (
          <>
            <ForGood userId={account} />
            {pageOpened ? (
              <Text size="T300" data-testid="delete-account-page-opened">
                {`Once ${provider} has deleted it, this device is signed out, and Dirac asks you what to do with the account here. Dirac cannot confirm a deletion made there.`}
              </Text>
            ) : (
              <Text size="T300">
                You delete it on the page of {provider}. Check that it shows <b>{account}</b> first.
              </Text>
            )}
            {pageFailed && <Failure text={`Dirac could not open the page: ${pageFailed}.`} />}
            <Actions>
              <Button
                variant={pageOpened ? 'Secondary' : 'Critical'}
                fill={pageOpened ? 'Soft' : 'Solid'}
                onClick={() => {
                  openPage(providerPage).catch(() => undefined);
                }}
              >
                <Text size="B400">{pageOpened ? 'Open Again' : `Continue on ${provider}`}</Text>
              </Button>
            </Actions>
          </>
        )}
      </Box>
    </RecoveryDialog>
  );
}

/** Settings > Account: deleting the account shown, at the end. */
export function DeleteAccount() {
  const account = useAccount();
  const [open, setOpen] = useState(false);
  return (
    <Box direction="Column" gap="100">
      <Text size="L400">Delete Account</Text>
      <SequenceCard
        className={SequenceCardStyle}
        variant="SurfaceVariant"
        direction="Column"
        gap="400"
      >
        <SettingTile
          title="Delete Account"
          description={`Delete ${account} on its homeserver, for good, and remove it from this device.`}
          after={
            <Button
              size="300"
              variant="Critical"
              fill="Soft"
              outlined
              radii="300"
              onClick={() => setOpen(true)}
              data-testid="delete-account"
            >
              <Text size="B300">Delete</Text>
            </Button>
          }
        />
      </SequenceCard>
      {open && <DeleteAccountDialog onClose={() => setOpen(false)} />}
    </Box>
  );
}
