import React, { forwardRef, useCallback } from 'react';
import { Dialog, Header, config, Box, Text, Button, Spinner, color } from 'folds';
import { AsyncStatus, useAsyncCallback } from '../hooks/useAsyncCallback';
import { MeantPresses } from '../hooks/useMeantPress';
import { InfoCard } from './info-card';
import { useAppBackend } from './BackendLoader';
import { useAccount, useSignIn, useStreamItems, useStreamValue } from '../../backend/hooks';
import { removeAccount } from '../utils/accountRemoval';
import {
  DeletionNotKnown,
  unresolvedDeletion,
} from '../features/preferences/account/DeletionNotKnown';

type LogoutDialogProps = {
  handleClose: () => void;
};
export const LogoutDialog = forwardRef<HTMLDivElement, LogoutDialogProps>(
  ({ handleClose }, ref) => {
    const backend = useAppBackend();
    const account = useAccount();
    const signIn = useSignIn();
    const session = useStreamValue('session', {}, account);
    const rooms = useStreamItems('rooms', {}, account);
    const hasEncryptedRoom = rooms.some((room) => room.encrypted);
    // A deletion of this sign-in that nobody knows the outcome of.
    const deletion = useStreamItems('accounts', {}, undefined).find(
      (one) => one.account === account && one.signIn === signIn
    )?.deletion;

    // Logging out then says that the user was told.
    const told = unresolvedDeletion(deletion);
    const [logoutState, logout] = useAsyncCallback<void, Error, []>(
      useCallback(
        () => removeAccount(backend, account, { signIn, deletionAcknowledged: told }),
        [backend, account, signIn, told]
      )
    );

    const ongoingLogout = logoutState.status === AsyncStatus.Loading;

    // What the account's encrypted messages depend on after this device is
    // gone: recovery, which this device may not have opened or the account
    // may not have at all.
    const recovery = session?.recovery;
    return (
      <Dialog variant="Surface" ref={ref} tabIndex={-1} data-testid="logout-dialog">
        <Header
          style={{
            padding: `0 ${config.space.S200} 0 ${config.space.S400}`,
            borderBottomWidth: config.borderWidth.B300,
          }}
          variant="Surface"
          size="500"
        >
          <Box grow="Yes">
            <Text size="H4">Logout</Text>
          </Box>
        </Header>
        <Box style={{ padding: config.space.S400 }} direction="Column" gap="400">
          {hasEncryptedRoom && recovery === 'incomplete' && (
            <InfoCard
              variant="Critical"
              title="Unverified Device"
              description="Verify your device before logging out to save your encrypted messages."
            />
          )}
          {hasEncryptedRoom && recovery === 'disabled' && (
            <InfoCard
              variant="Critical"
              title="Alert"
              description="Set up recovery before logging out to avoid losing access to your encrypted messages."
            />
          )}
          {unresolvedDeletion(deletion) ? (
            <DeletionNotKnown who={account} page={deletion === 'onProviderPage'} since="working" />
          ) : (
            <Text priority="400">You’re about to log out. Are you sure?</Text>
          )}
          {logoutState.status === AsyncStatus.Error && (
            <Text style={{ color: color.Critical.Main }} size="T300">
              Failed to logout! {logoutState.error.message}
            </Text>
          )}
          <Box direction="Column" gap="200">
            <MeantPresses opens>
              <Button
                variant="Critical"
                onClick={() => logout().catch(() => undefined)}
                disabled={ongoingLogout}
                before={ongoingLogout && <Spinner variant="Critical" fill="Solid" size="200" />}
              >
                <Text size="B400">Logout</Text>
              </Button>
            </MeantPresses>
            <Button variant="Secondary" fill="Soft" onClick={handleClose} disabled={ongoingLogout}>
              <Text size="B400">Cancel</Text>
            </Button>
          </Box>
        </Box>
      </Dialog>
    );
  }
);
