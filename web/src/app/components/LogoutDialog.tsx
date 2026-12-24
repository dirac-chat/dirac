import React, { forwardRef, useCallback, useEffect, useState } from 'react';
import { Dialog, Header, config, Box, Text, Button, Spinner, color } from 'folds';
import { AsyncStatus, useAsyncCallback } from '../hooks/useAsyncCallback';
import { useAlive } from '../hooks/useAlive';
import { InfoCard } from './info-card';
import { useAppBackend } from './BackendLoader';
import {
  useAccount,
  useCommand,
  useSignIn,
  useStreamItems,
  useStreamValue,
} from '../../backend/hooks';
import { removeAccount } from '../utils/accountRemoval';
import {
  DeletionNotKnown,
  unresolvedDeletion,
} from '../features/settings/account/DeletionNotKnown';
import {
  BACKUP_DISABLED_EVENT,
  KEY_BACKUP_EVENT,
  backupChoice,
} from '../features/recovery/backupChoice';
import { keysNotSavedText, logoutLoss } from '../features/recovery/logoutLoss';

/**
 * How long the dialog waits to hear which message keys are left. The backend
 * answers sooner, whatever the homeserver does.
 */
const BACK_UP_PATIENCE = 20_000;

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

    const keyBackup = useStreamValue('keyBackup', {}, account);
    const backupSetting = useStreamValue('accountData', { type: KEY_BACKUP_EVENT }, account);
    const oldBackupSetting = useStreamValue(
      'accountData',
      { type: BACKUP_DISABLED_EVENT },
      account
    );
    const loss = hasEncryptedRoom
      ? logoutLoss(session, keyBackup, backupChoice(backupSetting, oldBackupSetting))
      : undefined;
    // Keys that reach the backup while the dialog is open: the notice says so
    // in its place, and the buttons below it stay where they are.
    const [toldNotSaved, setToldNotSaved] = useState(false);
    if (loss === 'keysNotSaved' && !toldNotSaved) setToldNotSaved(true);
    const savedSince =
      toldNotSaved &&
      loss === undefined &&
      session?.recovery === 'enabled' &&
      keyBackup?.state === 'enabled';

    // The last keys, as of a message written a moment ago, go to the backup
    // as the dialog opens. Logging out waits for them, for a while, and stops
    // to say what is left; pressed again, it goes ahead.
    const command = useCommand();
    const alive = useAlive();
    const checksKeys = hasEncryptedRoom && (loss === undefined || loss === 'keysNotSaved');
    const keysLeft = useCallback(
      (): Promise<number | undefined> =>
        Promise.race([
          command('crypto.backUpKeys', {}).then(
            ({ waiting }) => waiting,
            () => undefined
          ),
          new Promise<undefined>((resolve) => {
            setTimeout(() => resolve(undefined), BACK_UP_PATIENCE);
          }),
        ]),
      [command]
    );
    useEffect(() => {
      if (checksKeys) keysLeft();
    }, [checksKeys, keysLeft]);
    const [saving, setSaving] = useState(false);
    const [stopped, setStopped] = useState<'keysNotSaved' | 'notChecked'>();
    const notice = loss ?? (savedSince ? undefined : stopped);
    const handleLogout = async () => {
      if (checksKeys && notice === undefined) {
        setSaving(true);
        const left = await keysLeft();
        // Canceled meanwhile.
        if (!alive()) return;
        setSaving(false);
        if (left !== 0) {
          setStopped(left === undefined ? 'notChecked' : 'keysNotSaved');
          return;
        }
      }
      logout().catch(() => undefined);
    };
    const busy = saving || ongoingLogout;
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
          {notice === 'unverified' && (
            <InfoCard
              variant="Critical"
              title="Unverified Device"
              description="Verify your device before logging out to save your encrypted messages."
            />
          )}
          {notice === 'noRecovery' && (
            <InfoCard
              variant="Critical"
              title="Alert"
              description="Set up recovery before logging out to avoid losing access to your encrypted messages."
            />
          )}
          {notice === 'backupOff' && (
            <InfoCard
              variant="Critical"
              title="No Message Backup"
              description="The keys of your encrypted messages may be only on this device. Export them in Settings > Devices before logging out to avoid losing access to these messages."
            />
          )}
          {notice === 'keysNotSaved' && (
            <InfoCard
              variant="Critical"
              title="Message Keys Not Saved Yet"
              description={keysNotSavedText(keyBackup?.waiting ?? 0)}
            />
          )}
          {notice === 'notChecked' && (
            <InfoCard
              variant="Critical"
              title="Message Keys Not Checked"
              description="Dirac could not check whether all keys of your encrypted messages are in your message backup. If you log out now, you may lose access to some of these messages."
            />
          )}
          {savedSince && (
            <InfoCard
              variant="Success"
              title="Message Keys Saved"
              description="All keys of your encrypted messages are in your message backup now."
            />
          )}
          {unresolvedDeletion(deletion) ? (
            <DeletionNotKnown who={account} page={deletion === 'onProviderPage'} since="working" />
          ) : (
            <Text priority="400" role="status">
              {saving
                ? 'Saving the last keys of your encrypted messages…'
                : 'You’re about to log out. Are you sure?'}
            </Text>
          )}
          {logoutState.status === AsyncStatus.Error && (
            <Text style={{ color: color.Critical.Main }} size="T300">
              Failed to logout! {logoutState.error.message}
            </Text>
          )}
          <Box direction="Column" gap="200">
            <Button
              variant="Critical"
              onClick={handleLogout}
              disabled={busy}
              before={busy && <Spinner variant="Critical" fill="Solid" size="200" />}
            >
              <Text size="B400">Logout</Text>
            </Button>
            <Button variant="Secondary" fill="Soft" onClick={handleClose} disabled={ongoingLogout}>
              <Text size="B400">Cancel</Text>
            </Button>
          </Box>
        </Box>
      </Dialog>
    );
  }
);
