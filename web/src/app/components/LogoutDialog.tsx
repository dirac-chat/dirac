import React, { ReactNode, Ref, useEffect, useRef } from 'react';
import { Box, Button, Dialog, Header, Spinner, Text, color, config } from 'folds';
import {
  useAccount,
  useRetainStream,
  useSignIn,
  useStreamItems,
  useStreamValue,
} from '../../backend/hooks';
import type { RecoveryState } from '../../backend/protocol.gen';
import {
  DeletionNotKnown,
  unresolvedDeletion,
} from '../features/preferences/account/DeletionNotKnown';
import { useAlive } from '../hooks/useAlive';
import { AsyncStatus, useAsyncCallback } from '../hooks/useAsyncCallback';
import { MeantPresses } from '../hooks/useMeantPress';
import { useEncryptedRooms } from '../hooks/useRooms';
import { removeAccount } from '../utils/accountRemoval';
import { reasonOf } from '../utils/reasonOf';
import { useAppBackend } from './BackendLoader';
import { InfoCard } from './info-card';

/** What is to be done first, for the messages only this device can read. */
const FIRST: Partial<Record<RecoveryState, { title: string; description: string }>> = {
  incomplete: {
    title: 'Unverified Device',
    description: 'Verify your device before logging out to save your encrypted messages.',
  },
  disabled: {
    title: 'Alert',
    description:
      'Set up recovery before logging out to avoid losing access to your encrypted messages.',
  },
};

const useKeysAtRisk = () => {
  const account = useAccount();
  useRetainStream('rooms', {}, account);
  const anyEncrypted = useEncryptedRooms().size > 0;
  const recovery = useStreamValue('session', {}, account)?.recovery;
  return anyEncrypted && recovery ? FIRST[recovery] : undefined;
};

/** The buttons, and why the last try failed. */
function Answers({
  over,
  signIn,
  deletionAcknowledged,
  onClose,
}: {
  /** What stands over them: they move as it comes, and a press was for what stood there. */
  over: string;
  signIn: string | undefined;
  /** The question says that nobody knows whether the account was deleted. */
  deletionAcknowledged: boolean;
  onClose: () => void;
}) {
  const backend = useAppBackend();
  const account = useAccount();
  const alive = useAlive();
  const running = useRef(false);
  const [leaving, leave] = useAsyncCallback<void, unknown, []>(() =>
    removeAccount(backend, account, { signIn, deletionAcknowledged }).catch((error: unknown) => {
      running.current = false;
      throw error;
    })
  );
  // Nothing is left to press once it is done.
  const busy = leaving.status === AsyncStatus.Loading || leaving.status === AsyncStatus.Success;
  const logOut = () => {
    if (running.current) return;
    running.current = true;
    leave().then(
      // What shows the box can outlast the account. One that was left meanwhile
      // closes nothing: another can be open in its place.
      () => alive() && onClose(),
      () => undefined
    );
  };
  return (
    <>
      {leaving.status === AsyncStatus.Error && (
        <Text size="T300" role="alert" style={{ color: color.Critical.Main }}>
          {`Couldn’t log out. ${reasonOf(leaving.error)}`}
        </Text>
      )}
      <Box direction="Column" gap="200">
        <MeantPresses opens offered={`${over} ${leaving.status === AsyncStatus.Error}`}>
          <Button
            variant="Critical"
            disabled={busy}
            before={busy && <Spinner variant="Critical" fill="Solid" size="200" />}
            onClick={logOut}
          >
            <Text size="B400">Log Out</Text>
          </Button>
        </MeantPresses>
        <Button variant="Secondary" fill="Soft" disabled={busy} onClick={onClose}>
          <Text size="B400">Cancel</Text>
        </Button>
      </Box>
    </>
  );
}

const UNSENT = {
  title: 'Unsent Messages',
  description:
    'Logging out permanently deletes any unsent messages, attachments, and edits. You can cancel and send them first.',
};

type LogoutDialogProps = {
  /** Something is still to be sent, as known before it opened: it does not move as that comes. */
  unsent?: boolean;
  /** The user cancels, or the account is logged out. */
  handleClose: () => void;
  ref?: Ref<HTMLDivElement>;
};

/**
 * Asks whether to log out the account around it. Whoever shows it closes it on
 * Escape and on a press beside it; it takes the focus itself, so that an Enter
 * out of habit answers nothing.
 */
export function LogoutDialog({ unsent = false, handleClose, ref }: LogoutDialogProps) {
  const account = useAccount();
  const signIn = useSignIn();
  const listed = useStreamItems('accounts', {}, undefined).find(
    (one) => one.account === account && one.signIn === signIn
  );
  const deletion = listed?.deletion;
  // Also gone by another window's doing: there is nothing left to ask.
  const wasListed = useRef(false);
  const isListed = !!listed;
  useEffect(() => {
    if (!isListed && wasListed.current) handleClose();
    wasListed.current = isListed;
  }, [isListed, handleClose]);
  const notKnown = unresolvedDeletion(deletion);

  const atRisk = useKeysAtRisk();
  let question: ReactNode = <Text priority="400">Log out of this account?</Text>;
  if (notKnown) {
    question = (
      <DeletionNotKnown who={account} page={deletion === 'onProviderPage'} since="working" />
    );
  }
  return (
    <Dialog ref={ref} variant="Surface" tabIndex={-1} data-testid="logout-dialog">
      <Header
        variant="Surface"
        size="500"
        style={{
          padding: `0 ${config.space.S200} 0 ${config.space.S400}`,
          borderBottomWidth: config.borderWidth.B300,
        }}
      >
        <Text size="H4">Log Out</Text>
      </Header>
      <Box direction="Column" gap="400" style={{ padding: config.space.S400 }}>
        {unsent && <InfoCard variant="Critical" {...UNSENT} />}
        {atRisk && <InfoCard variant="Critical" {...atRisk} />}
        {question}
        <Answers
          over={`${atRisk?.title ?? ''} ${notKnown && deletion}`}
          signIn={signIn}
          deletionAcknowledged={notKnown}
          onClose={handleClose}
        />
      </Box>
    </Dialog>
  );
}
