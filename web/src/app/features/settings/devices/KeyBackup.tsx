import React, { MouseEventHandler, useCallback, useEffect, useState } from 'react';
import { FocusTrap } from 'focus-trap-react';
import {
  Badge,
  Box,
  Button,
  color,
  config,
  Icon,
  IconButton,
  Icons,
  Menu,
  percent,
  ProgressBar,
  RectCords,
  Spinner,
  Text,
} from 'folds';
import { InfoCard } from '../../../components/info-card';
import { PopOut } from '../../../components/popout';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../../../components/drawer/focusTrap';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { useAlive } from '../../../hooks/useAlive';
import { stopPropagation } from '../../../utils/keyboard';
import { useAccount, useCommand, useStreamValue } from '../../../../backend/hooks';
import { BackupInfo, RestoreProgress, RestoredBackup } from '../../../../backend/protocol.gen';

function BackupStatus({ enabled }: { enabled: boolean }) {
  return (
    <Box as="span" gap="100" alignItems="Center">
      <Badge variant={enabled ? 'Success' : 'Critical'} fill="Solid" size="200" radii="Pill" />
      <Text
        as="span"
        size="L400"
        style={{ color: enabled ? color.Success.Main : color.Critical.Main }}
      >
        {enabled ? 'Connected' : 'Disconnected'}
      </Text>
    </Box>
  );
}

function BackupSyncing({ count }: { count: number }) {
  return (
    <Box as="span" gap="100" alignItems="Center">
      <Spinner size="50" variant="Primary" fill="Soft" />
      <Text as="span" size="L400" style={{ color: color.Primary.Main }}>
        Syncing ({count})
      </Text>
    </Box>
  );
}

function BackupTrustInfo({ info }: { info: BackupInfo }) {
  return (
    <Box direction="Column" data-testid="backup-trust">
      {info.keyMatches ? (
        <Text size="T200" style={{ color: color.Success.Main }}>
          <b>Backup has trusted decryption key.</b>
        </Text>
      ) : (
        <Text size="T200" style={{ color: color.Critical.Main }}>
          <b>Backup does not have trusted decryption key!</b>
        </Text>
      )}
      {info.trusted ? (
        <Text size="T200" style={{ color: color.Success.Main }}>
          <b>Backup has trusted by signature.</b>
        </Text>
      ) : (
        <Text size="T200" style={{ color: color.Critical.Main }}>
          <b>Backup does not have trusted signature!</b>
        </Text>
      )}
    </Box>
  );
}

function RestoreReport({ restored }: { restored: RestoredBackup }) {
  const { total, imported, skipped, failed } = restored;
  return (
    <Box direction="Column" data-testid="backup-restored">
      <Text size="T200">
        Restored {total} {total === 1 ? 'key' : 'keys'} from the backup: {imported} new, {skipped}{' '}
        already on this device.
      </Text>
      {failed > 0 && (
        <Text size="T200" style={{ color: color.Warning.Main }}>
          <b>
            {failed} {failed === 1 ? 'key' : 'keys'} could not be read.
          </b>
        </Text>
      )}
    </Box>
  );
}

function BackupProgressFetching() {
  return (
    <Box grow="Yes" gap="200" alignItems="Center" data-testid="backup-restore-progress">
      <Badge variant="Secondary" fill="Solid" radii="300">
        <Text size="L400">Restoring: 0%</Text>
      </Badge>
      <Box grow="Yes" direction="Column">
        <ProgressBar variant="Secondary" size="300" min={0} max={1} value={0} />
      </Box>
      <Spinner size="50" variant="Secondary" fill="Soft" />
    </Box>
  );
}

function BackupProgress({ total, done }: RestoreProgress) {
  // The keys are still being fetched.
  if (total === 0) return <BackupProgressFetching />;
  return (
    <Box grow="Yes" gap="200" alignItems="Center" data-testid="backup-restore-progress">
      <Badge variant="Secondary" fill="Solid" radii="300">
        <Text size="L400">
          Restoring: {`${Math.round(total > 0 ? percent(0, total, done) : 0)}%`}
        </Text>
      </Badge>
      <Box grow="Yes" direction="Column">
        <ProgressBar variant="Secondary" size="300" min={0} max={Math.max(total, 1)} value={done} />
      </Box>
      <Badge variant="Secondary" fill="Soft" radii="Pill">
        <Text size="L400">
          {done} / {total}
        </Text>
      </Badge>
    </Box>
  );
}

/**
 * The account's backup of room keys, as this device takes part in it:
 * whether it backs keys up, how many wait to go up, whether its key opens
 * the backup and the backup is trusted, and fetching every key the backup
 * holds.
 */
export function KeyBackupTile() {
  const account = useAccount();
  const command = useCommand();
  const alive = useAlive();
  const backup = useStreamValue('keyBackup', {}, account);
  const session = useStreamValue('session', {}, account);
  const [info, setInfo] = useState<BackupInfo>();
  const [menuCords, setMenuCords] = useState<RectCords>();

  const enabled = backup?.state === 'enabled';
  const waiting = backup?.waiting ?? 0;
  const restore = backup?.restore;

  // The homeserver's backup, read again whenever this device's part changes.
  const state = backup?.state;
  useEffect(() => {
    command('crypto.backupInfo', {}).then(
      (latest) => alive() && setInfo(latest),
      () => undefined
    );
  }, [command, alive, state]);

  const [restoreState, restoreBackup] = useAsyncCallback(
    useCallback(() => command('crypto.restoreBackup', {}), [command])
  );
  const restoring = restoreState.status === AsyncStatus.Loading || !!restore;
  // Only a backup the key this device holds opens can be restored.
  const canRestore = !restoring && info?.keyMatches === true;

  const handleMenu: MouseEventHandler<HTMLButtonElement> = (evt) => {
    setMenuCords(evt.currentTarget.getBoundingClientRect());
  };
  const handleRestore = () => {
    setMenuCords(undefined);
    restoreBackup().catch(() => undefined);
  };

  return (
    <InfoCard
      variant="Surface"
      title="Encryption Backup"
      after={
        <Box alignItems="Center" gap="200" data-testid="key-backup" data-state={backup?.state}>
          {waiting === 0 ? <BackupStatus enabled={enabled} /> : <BackupSyncing count={waiting} />}
          <IconButton
            aria-pressed={!!menuCords}
            aria-label="Backup Options"
            size="300"
            variant="Surface"
            radii="300"
            onClick={handleMenu}
          >
            <Icon size="100" src={Icons.VerticalDots} />
          </IconButton>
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
                <Menu style={{ padding: config.space.S100 }}>
                  <Box direction="Column" gap="100">
                    <InfoCard
                      variant="SurfaceVariant"
                      title="Backup Details"
                      description={
                        <span data-testid="backup-details">
                          <span>Version: {info?.version ?? 'NIL'}</span>
                          <br />
                          <span>Keys: {info?.count ?? 'NIL'}</span>
                        </span>
                      }
                    />
                    <Button
                      size="300"
                      variant="Success"
                      radii="300"
                      aria-disabled={!canRestore}
                      onClick={canRestore ? handleRestore : undefined}
                      before={<Icon size="100" src={Icons.Download} />}
                    >
                      <Text size="B300">Restore Backup</Text>
                    </Button>
                  </Box>
                </Menu>
              </FocusTrap>
            }
          />
        </Box>
      }
    >
      {backup?.uploadFailed && (
        <Text size="T200" style={{ color: color.Critical.Main }}>
          <b>Some keys could not be backed up. They are tried again later.</b>
        </Text>
      )}
      {!enabled && info && info.version === null && (
        <Text size="T200" style={{ color: color.Critical.Main }}>
          <b>No backup present on server!</b>
        </Text>
      )}
      {!backup?.uploadFailed && !enabled && info?.version && <BackupTrustInfo info={info} />}
      {info?.version && info.keyMatches === null && (
        <Text size="T200" style={{ color: color.Warning.Main }}>
          <b>Backup decryption key is not cached on this device yet.</b>
        </Text>
      )}
      {info?.version && session?.verified === false && (
        <Text size="T200" style={{ color: color.Warning.Main }}>
          <b>
            Current device is not verified. Backup restore may still work, but verification is
            recommended.
          </b>
        </Text>
      )}
      {restoreState.status === AsyncStatus.Error && (
        <Text size="T200" style={{ color: color.Critical.Main }}>
          <b>
            {restoreState.error instanceof Error ? restoreState.error.message : 'Unexpected Error!'}
          </b>
        </Text>
      )}
      {restore && <BackupProgress done={restore.done} total={restore.total} />}
      {restoreState.status === AsyncStatus.Success && !restore && (
        <RestoreReport restored={restoreState.data} />
      )}
    </InfoCard>
  );
}
