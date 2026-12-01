import React, { MouseEventHandler, ReactNode, useCallback, useState } from 'react';
import {
  useSetAtom } from 'jotai';
import {
  Box,
  Text,
  Chip,
  Icon,
  Icons,
  RectCords,
  Menu,
  config,
  MenuItem,
  color,
} from 'folds';
import { FocusTrap } from 'focus-trap-react';
import { drawerAwareAllowOutsideClick, drawerAwareClickOutsideDeactivates } from './drawer/focusTrap';
import { stopPropagation } from '../utils/keyboard';
import { SettingTile } from './setting-tile';
import { SecretStorageKeyContent } from '../../types/matrix/accountData';
import { SecretStorageRecoveryKey, SecretStorageRecoveryPassphrase } from './SecretStorage';
import { useMatrixClient } from '../hooks/useMatrixClient';
import { AsyncStatus, useAsyncCallback } from '../hooks/useAsyncCallback';
import { backupRestoreProgressAtom, BackupProgressStatus, setBackupRestoreStateAtom } from '../state/backupRestore';
import { cryptoRecoveryStatusAtom } from '../state/cryptoRecovery';
import { runManualCryptoRecovery } from '../features/crypto/cryptoRecovery';
import { ManualRecoveryResult } from '../features/crypto/types';
import { PopOut } from './popout';

export enum ManualVerificationMethod {
  RecoveryPassphrase = 'passphrase',
  RecoveryKey = 'key',
}
type ManualVerificationMethodSwitcherProps = {
  value: ManualVerificationMethod;
  onChange: (value: ManualVerificationMethod) => void;
};
export function ManualVerificationMethodSwitcher({
  value,
  onChange,
}: ManualVerificationMethodSwitcherProps) {
  const [menuCords, setMenuCords] = useState<RectCords>();

  const handleMenu: MouseEventHandler<HTMLButtonElement> = (evt) => {
    setMenuCords(evt.currentTarget.getBoundingClientRect());
  };

  const handleSelect = (method: ManualVerificationMethod) => {
    setMenuCords(undefined);
    onChange(method);
  };

  return (
    <>
      <Chip
        type="button"
        variant="Secondary"
        fill="Soft"
        radii="Pill"
        before={<Icon size="100" src={Icons.ChevronBottom} />}
        onClick={handleMenu}
      >
        <Text as="span" size="B300">
          {value === ManualVerificationMethod.RecoveryPassphrase && 'Recovery Passphrase'}
          {value === ManualVerificationMethod.RecoveryKey && 'Recovery Key'}
        </Text>
      </Chip>
      <PopOut
        anchor={menuCords}
        offset={5}
        position="Bottom"
        align="End"
        content={
          <FocusTrap
            focusTrapOptions={{
              initialFocus: false,
              onDeactivate: () => setMenuCords(undefined),
              clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
              allowOutsideClick: drawerAwareAllowOutsideClick,
              isKeyForward: (evt: KeyboardEvent) =>
                evt.key === 'ArrowDown' || evt.key === 'ArrowRight',
              isKeyBackward: (evt: KeyboardEvent) =>
                evt.key === 'ArrowUp' || evt.key === 'ArrowLeft',
              escapeDeactivates: stopPropagation,
            }}
          >
            <Menu>
              <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
                <MenuItem
                  size="300"
                  variant="Surface"
                  aria-selected={value === ManualVerificationMethod.RecoveryPassphrase}
                  radii="300"
                  onClick={() => handleSelect(ManualVerificationMethod.RecoveryPassphrase)}
                >
                  <Box grow="Yes">
                    <Text size="T300">Recovery Passphrase</Text>
                  </Box>
                </MenuItem>
                <MenuItem
                  size="300"
                  variant="Surface"
                  aria-selected={value === ManualVerificationMethod.RecoveryKey}
                  radii="300"
                  onClick={() => handleSelect(ManualVerificationMethod.RecoveryKey)}
                >
                  <Box grow="Yes">
                    <Text size="T300">Recovery Key</Text>
                  </Box>
                </MenuItem>
              </Box>
            </Menu>
          </FocusTrap>
        }
      />
    </>
  );
}

type ManualVerificationTileProps = {
  secretStorageKeyId: string;
  secretStorageKeyContent: SecretStorageKeyContent;
  options?: ReactNode;
};
export function ManualVerificationTile({
  secretStorageKeyId,
  secretStorageKeyContent,
  options,
}: ManualVerificationTileProps) {
  const mx = useMatrixClient();
  const setRestoreProgress = useSetAtom(backupRestoreProgressAtom);
  const setBackupRestoreState = useSetAtom(setBackupRestoreStateAtom);
  const setCryptoRecoveryStatus = useSetAtom(cryptoRecoveryStatusAtom);

  const hasPassphrase = !!secretStorageKeyContent.passphrase;
  const [method, setMethod] = useState(
    hasPassphrase
      ? ManualVerificationMethod.RecoveryPassphrase
      : ManualVerificationMethod.RecoveryKey
  );

  const verifyAndRestoreBackup = useCallback(
    async (recoveryKey: Uint8Array): Promise<ManualRecoveryResult> => {
      setBackupRestoreState({ status: BackupProgressStatus.Fetching });
      setCryptoRecoveryStatus((prev) => ({
        ...prev,
        backupRestoreInFlight: true,
        lastBackupRestoreError: undefined,
      }));
      const result = await runManualCryptoRecovery({
        mx,
        secretStorageKeyId,
        recoveryKey,
        onProgress(progress) {
          setRestoreProgress(progress);
        },
      });
      setCryptoRecoveryStatus((prev) => ({
        ...prev,
        currentDeviceVerified: true,
        backupDecryptionKeyCached: result.backupKeyLoaded,
        backupRestoreInFlight: false,
        lastBackupRestoreError: result.restoreError,
      }));
      return result;
    },
    [mx, secretStorageKeyId, setBackupRestoreState, setCryptoRecoveryStatus, setRestoreProgress]
  );

  const [verifyState, handleDecodedRecoveryKey] = useAsyncCallback<
    ManualRecoveryResult,
    Error,
    [Uint8Array]
  >(
    verifyAndRestoreBackup
  );
  const verifying = verifyState.status === AsyncStatus.Loading;

  return (
    <Box direction="Column" gap="200">
      <SettingTile
        title="Verify Manually"
        description={hasPassphrase ? 'Select a verification method.' : 'Provide recovery key.'}
        after={
          <Box alignItems="Center" gap="200">
            {hasPassphrase && (
              <ManualVerificationMethodSwitcher value={method} onChange={setMethod} />
            )}
            {options}
          </Box>
        }
      />
      {verifyState.status === AsyncStatus.Success ? (
        <Box direction="Column" gap="100">
          <Text size="T200" style={{ color: color.Success.Main }}>
            <b>Device verified!</b>
          </Text>
          {verifyState.data.restoreError && (
            <Text size="T200" style={{ color: color.Warning.Main }}>
              <b>{`Backup restore failed: ${verifyState.data.restoreError}`}</b>
            </Text>
          )}
        </Box>
      ) : (
        <Box direction="Column" gap="100">
          {method === ManualVerificationMethod.RecoveryKey && (
            <SecretStorageRecoveryKey
              processing={verifying}
              keyContent={secretStorageKeyContent}
              onDecodedRecoveryKey={handleDecodedRecoveryKey}
            />
          )}
          {method === ManualVerificationMethod.RecoveryPassphrase &&
            secretStorageKeyContent.passphrase && (
              <SecretStorageRecoveryPassphrase
                processing={verifying}
                keyContent={secretStorageKeyContent}
                passphraseContent={secretStorageKeyContent.passphrase}
                onDecodedRecoveryKey={handleDecodedRecoveryKey}
              />
            )}
          {verifyState.status === AsyncStatus.Error && (
            <Text size="T200" style={{ color: color.Critical.Main }}>
              <b>{verifyState.error.message}</b>
            </Text>
          )}
        </Box>
      )}
    </Box>
  );
}
