import React, { FormEventHandler, ReactNode, useId, useState } from 'react';
import { Box, Checkbox, Icons, Spinner, Text } from 'folds';
import type { AccountManagement, DeletionLook } from '../../../../backend/protocol.gen';
import { useAccount, useCommand, useSignIn } from '../../../../backend/hooks';
import { UiaStep } from '../../../components/uia';
import { useKeptRead } from '../../../hooks/useKeptRead';
import { MeantPresses } from '../../../hooks/useMeantPress';
import { openExternalUrlOnceKnown } from '../../../utils/desktop';
import { getMxIdServer } from '../../../utils/matrix';
import { RecoveryDialog } from '../../recovery/RecoveryDialogs';
import { Act } from '../controls';
import { WebLink } from '../links';
import { Problem, reasonOf, useAct } from '../useAct';
import { DeletionNotKnown, RemoveFailedText } from './DeletionNotKnown';
import { useDeletion } from './useDeletion';

const TITLE = 'Delete Account';
const ABOUT_DATA = 'https://app.dirac.chat/delete-account.html';

function Acts({ children }: { children: ReactNode }) {
  return (
    <Box gap="200" justifyContent="End" wrap="Wrap">
      {children}
    </Box>
  );
}

function Waiting({ children }: { children: ReactNode }) {
  return (
    <Box gap="300" alignItems="Center" role="status">
      <Spinner variant="Secondary" size="200" />
      <Text size="T300">{children}</Text>
    </Box>
  );
}

/** What goes with the account, wherever it is deleted. */
function WhatGoes() {
  return (
    <Text size="T300">
      <b>{useAccount()}</b> leaves all its rooms, every device is signed out, and nobody can use
      this Matrix ID again.
    </Text>
  );
}

function Ask({
  erase,
  busy,
  problem,
  onErase,
  onDelete,
  onClose,
}: {
  erase: boolean;
  busy: boolean;
  problem?: string;
  onErase: (erase: boolean) => void;
  onDelete: () => void;
  onClose: () => void;
}) {
  const [id, noteId] = [useId(), useId()];
  const submit: FormEventHandler = (evt) => {
    evt.preventDefault();
    onDelete();
  };
  return (
    <Box as="form" direction="Column" gap="400" onSubmit={submit}>
      <WhatGoes />
      <Text size="T300">
        Messages you sent stay with the people who received them.{' '}
        <WebLink to={ABOUT_DATA}>What happens to my data</WebLink>
      </Text>
      <Box gap="300">
        <Checkbox
          id={id}
          size="300"
          variant="Primary"
          aria-describedby={noteId}
          checked={erase}
          disabled={busy}
          onClick={() => onErase(!erase)}
        />
        <Box direction="Column">
          <Text as="label" htmlFor={id} size="T300">
            Also ask to erase my messages
          </Text>
          <Text id={noteId} size="T200" priority="300">
            People who join later no longer see them, if your homeserver supports it.
          </Text>
        </Box>
      </Box>
      <Problem>{problem}</Problem>
      <Acts>
        <Act disabled={busy} onClick={onClose}>
          Cancel
        </Act>
        <Act acts submit tone="Critical" busy={busy}>
          Delete account
        </Act>
      </Acts>
    </Box>
  );
}

const LOOKS: Partial<Record<DeletionLook, string>> = {
  open: 'Your account still existed at the last check. Your homeserver may still be deleting it.',
  unreachable: 'Dirac couldn’t reach your homeserver to check.',
  underWay: "Dirac is still waiting for your homeserver's answer.",
};

/** The homeserver has no such request: its provider's page, or its people. */
function OnPage({ opened }: { opened: boolean }) {
  const command = useCommand();
  const account = useAccount();
  const signIn = useSignIn();
  const opening = useAct();
  const { data, error, refreshing, refetch } = useKeptRead<AccountManagement>({
    view: [account, signIn ?? null, 'deletion-page'],
    read: () => command('devices.accountManagement', { deviceIds: [] }),
  });
  const url = data?.deactivate ?? data?.account;
  if (!url) {
    if (refreshing) return <Waiting>Checking where to delete your account…</Waiting>;
    if (data && !data.unreachable) {
      return (
        <Text size="T300">
          {`${getMxIdServer(
            account
          )} doesn’t let apps delete accounts. It didn’t provide a deletion page either. Ask the server administrator to delete `}
          <b>{account}</b>. Nothing changed.
        </Text>
      );
    }
    return (
      <>
        <Text size="T300">
          Your homeserver doesn’t allow apps to delete accounts. Dirac couldn’t reach it to find the
          deletion page. Nothing changed.
        </Text>
        <Problem>{error ? reasonOf(error) : undefined}</Problem>
        <Acts>
          <Act icon={Icons.Reload} onClick={() => refetch()}>
            Try again
          </Act>
        </Acts>
      </>
    );
  }
  const { host } = new URL(url);
  const note = (isOpening: boolean) =>
    command('account.notePageDeletion', { signIn: signIn ?? '', opening: isOpening });
  const open = () => {
    // In the click itself: a browser opens no window later.
    const page = openExternalUrlOnceKnown();
    return opening.run(async () => {
      let shown = false;
      try {
        // Noted first: once the page is open, the account can be gone any time.
        await note(true);
      } catch (failure) {
        page.cancel();
        throw failure;
      }
      try {
        shown = await page.open(url);
      } catch (failure) {
        throw new Error(`Dirac could not open the page: ${reasonOf(failure)}`);
      } finally {
        if (!shown) await note(false);
      }
    });
  };
  return (
    <>
      {!opened && <WhatGoes />}
      <Text size="T300">
        {opened ? (
          `If ${host} deletes the account, you’ll be signed out. Dirac can’t confirm deletion on that site, so it will ask what to do with the data on this device.`
        ) : (
          <>
            You delete it on the page of {host}. Check that it shows <b>{account}</b> first.
          </>
        )}
      </Text>
      <Problem>{opening.problem}</Problem>
      <Acts>
        <Act
          tone={opened ? undefined : 'Critical'}
          icon={Icons.External}
          busy={opening.busy}
          onClick={open}
        >
          {opened ? 'Open again' : `Continue on ${host}`}
        </Act>
      </Acts>
    </>
  );
}

/**
 * Deletes the account of this page on its homeserver. It says "deleted" on
 * nothing but the homeserver's own answer; the backend then takes the
 * account off this device by itself, whether or not this window is open.
 */
export function DeleteAccount({ onClose }: { onClose: () => void }) {
  const account = useAccount();
  const [erase, setErase] = useState(false);
  const { step, opened, question, sending, looking, send, look, finish, askAgain } = useDeletion();

  if (question) {
    return (
      <RecoveryDialog
        title="Confirm It Is You"
        onClose={() => question.answer(null)}
        testId="delete-account"
        phase={question.stage?.fallback ? 'confirm' : 'password'}
        tone="Critical"
      >
        <UiaStep question={question} action="deletes your account" submit="Delete Account" />
      </RecoveryDialog>
    );
  }

  let shown: ReactNode;
  switch (step.t) {
    case 'otherWindow':
      shown = (
        <Text size="T300">
          You already requested deletion in another Dirac window. Check that window for the result.
        </Text>
      );
      break;
    case 'going':
      shown = (
        <Waiting>{`Your homeserver deleted ${account}. Removing its data from this device…`}</Waiting>
      );
      break;
    case 'replaced':
      shown = (
        <Text size="T300">
          {`Your homeserver deleted ${account}. You signed in again while deletion was in progress. That session will stay open until the server ends it.`}
        </Text>
      );
      break;
    case 'stopped':
    case 'unrecorded': {
      const unrecorded = step.t === 'unrecorded';
      const reason = looking.problem ?? step.error;
      shown = (
        <>
          <RemoveFailedText
            who={account}
            error={reason ? { message: reason } : undefined}
            unrecorded={unrecorded}
          />
          {unrecorded && (
            <Acts>
              <Act tone="Primary" busy={looking.busy} onClick={finish}>
                Try again
              </Act>
            </Acts>
          )}
        </>
      );
      break;
    }
    case 'refused':
      shown = (
        <>
          <Text size="T300">{`Your homeserver refused to delete the account: ${step.reason}`}</Text>
          <Acts>
            <Act onClick={askAgain}>Ask again</Act>
          </Acts>
        </>
      );
      break;
    case 'notKnown':
      if (step.look === 'sessionEnded') {
        shown = <DeletionNotKnown who={account} page={opened} since="ended" />;
        break;
      }
      shown = (
        <>
          <Text size="H5">{`Dirac does not know whether ${account} was deleted.`}</Text>
          <Text size="T300" role="status">
            {['Dirac didn’t receive confirmation.', step.look && LOOKS[step.look]]
              .filter(Boolean)
              .join(' ')}
          </Text>
          <Text size="T300">Nothing was removed from this device.</Text>
          <Acts>
            {step.look !== 'underWay' && (
              <Act disabled={looking.busy} onClick={askAgain}>
                Ask again
              </Act>
            )}
            <Act tone="Primary" busy={looking.busy} onClick={look}>
              Check again
            </Act>
          </Acts>
        </>
      );
      break;
    case 'page':
      shown = <OnPage opened={opened} />;
      break;
    default:
      shown = (
        <Ask
          erase={erase}
          busy={sending.busy}
          problem={sending.problem}
          onErase={setErase}
          onDelete={() => send(erase)}
          onClose={onClose}
        />
      );
  }
  const waits = sending.busy || step.t === 'going';
  return (
    <RecoveryDialog
      title={TITLE}
      onClose={waits ? undefined : onClose}
      testId="delete-account"
      phase={step.t}
      icon={Icons.Delete}
      tone="Critical"
    >
      {/* Another window or the homeserver can change what is shown. */}
      <MeantPresses offered={step.t}>{shown}</MeantPresses>
    </RecoveryDialog>
  );
}
