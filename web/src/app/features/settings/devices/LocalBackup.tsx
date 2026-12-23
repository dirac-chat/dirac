import { backendRuns } from '../../../host/ways';
import React, { FormEventHandler, useCallback, useEffect, useState, useId } from 'react';
import { Box, Button, color, Icon, Icons, Spinner, Text, toRem } from 'folds';
import { SequenceCard } from '../../../components/sequence-card';
import { SettingTile } from '../../../components/setting-tile';
import { SequenceCardStyle } from '../styles.css';
import { PasswordInput } from '../../../components/password-input';
import { ConfirmPasswordMatch } from '../../../components/ConfirmPasswordMatch';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { useAlive } from '../../../hooks/useAlive';
import { useFilePicker } from '../../../hooks/useFilePicker';
import { saveFile } from '../../../utils/desktop';
import { nativeSaveMade } from '../../../utils/nativeSave';
import { useAccount, useBackend, useCommand } from '../../../../backend/hooks';
import { BackendError } from '../../../../backend/client';
import { ImportedKeys } from '../../../../backend/protocol.gen';

/** What a failed export or import says to the user. */
const failure = (error: unknown): string => {
  if (error instanceof BackendError && error.code === 'timeout') {
    return 'This took too long and was stopped. Try again.';
  }
  if (error instanceof BackendError && error.code === 'bad_request') {
    return error.message.startsWith('wrong passphrase')
      ? 'That is not the password of this file.'
      : 'This file is not an export of encryption data.';
  }
  return error instanceof Error ? error.message : 'Unexpected Error!';
};

const EXPORT_NAME = 'dirac-keys.txt';

function ExportKeys() {
  const id = useId();
  const command = useCommand();
  const alive = useAlive();

  const [exportState, exportKeys] = useAsyncCallback<boolean, unknown, [string]>(
    useCallback(
      async (passphrase) => {
        // The desktop and Android apps save the export where the user picks
        // without the page ever holding it.
        if (backendRuns() === 'app') {
          const saved = await nativeSaveMade(
            (into) => command('crypto.exportKeys', { passphrase, into }),
            EXPORT_NAME
          );
          return saved === 'saved';
        }
        const { data } = await command('crypto.exportKeys', { passphrase });
        if (data === undefined) throw new Error('Unexpected Error! The export is missing.');

        const blob = new Blob([data], {
          type: 'text/plain;charset=us-ascii',
        });
        return saveFile(blob, EXPORT_NAME, { secret: true });
      },
      [command]
    )
  );

  const exporting = exportState.status === AsyncStatus.Loading;

  const handleSubmit: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    if (exporting) return;

    const { passwordInput, confirmPasswordInput } = evt.target as HTMLFormElement & {
      passwordInput: HTMLInputElement;
      confirmPasswordInput: HTMLInputElement;
    };

    const password = passwordInput.value;
    const confirmPassword = confirmPasswordInput.value;

    if (password !== confirmPassword) return;

    exportKeys(password).then(
      (saved) => {
        // Closing the Save dialog keeps the password, to try again.
        if (saved && alive()) {
          passwordInput.value = '';
          confirmPasswordInput.value = '';
        }
      },
      () => undefined
    );
  };

  return (
    <SettingTile>
      <Box as="form" onSubmit={handleSubmit} direction="Column" gap="100">
        <Box gap="200" alignItems="End">
          <ConfirmPasswordMatch initialValue>
            {(match, doMatch, passRef, confPassRef) => (
              <>
                <Box grow="Yes" direction="Column" gap="100">
                  <Text id={`${id}new`} size="L400">
                    New Password
                  </Text>
                  <PasswordInput
                    aria-labelledby={`${id}new`}
                    ref={passRef}
                    name="passwordInput"
                    size="400"
                    variant="Secondary"
                    radii="300"
                    required
                    onChange={doMatch}
                    readOnly={exporting}
                    autoFocus
                  />
                </Box>
                <Box grow="Yes" direction="Column" gap="100">
                  <Text id={`${id}confirm`} size="L400">
                    Confirm Password
                  </Text>
                  <PasswordInput
                    aria-labelledby={`${id}confirm`}
                    ref={confPassRef}
                    style={{ color: match ? undefined : color.Critical.Main }}
                    name="confirmPasswordInput"
                    size="400"
                    variant="Secondary"
                    radii="300"
                    required
                    onChange={doMatch}
                    readOnly={exporting}
                  />
                </Box>
              </>
            )}
          </ConfirmPasswordMatch>
          <Button
            type="submit"
            size="400"
            variant="Secondary"
            fill="Soft"
            outlined
            radii="300"
            disabled={exporting}
            before={exporting ? <Spinner size="200" variant="Secondary" fill="Soft" /> : undefined}
          >
            <Text as="span" size="B400">
              Export
            </Text>
          </Button>
        </Box>
        {backendRuns() === 'app' && exportState.status === AsyncStatus.Success && exportState.data && (
          <Text size="T200" data-testid="keys-exported">
            Saved.
          </Text>
        )}
        {exportState.status === AsyncStatus.Error && (
          <Text size="T200" style={{ color: color.Critical.Main }}>
            <b>{failure(exportState.error)}</b>
          </Text>
        )}
      </Box>
    </SettingTile>
  );
}

function ExportKeysTile() {
  const [expand, setExpand] = useState(false);

  return (
    <>
      <SettingTile
        title="Export Messages Data"
        description="Save password protected copy of encryption data on your device to decrypt messages later."
        after={
          <Box>
            <Button
              type="button"
              onClick={() => setExpand(!expand)}
              size="300"
              variant="Secondary"
              fill="Soft"
              outlined
              radii="300"
              before={
                <Icon size="100" src={expand ? Icons.ChevronTop : Icons.ChevronBottom} filled />
              }
            >
              <Text as="span" size="B300" truncate>
                {expand ? 'Collapse' : 'Expand'}
              </Text>
            </Button>
          </Box>
        }
      />
      {expand && <ExportKeys />}
    </>
  );
}

type ImportKeysProps = {
  file: File;
  onDone?: (result: ImportedKeys) => void;
};
function ImportKeys({ file, onDone }: ImportKeysProps) {
  const id = useId();
  const backend = useBackend();
  const account = useAccount();
  const alive = useAlive();

  const [decryptState, decryptFile] = useAsyncCallback<ImportedKeys, unknown, [string]>(
    useCallback(
      async (passphrase) => {
        // A staged file is used once, so every attempt hands it over again.
        const ref = await backend.stage(file, account);
        try {
          return await backend.request('crypto.importKeys', { passphrase, file: ref }, account);
        } finally {
          // Gone if the import took it; dropped if it failed before.
          backend.discard(ref, account);
        }
      },
      [backend, account, file]
    )
  );

  const decrypting = decryptState.status === AsyncStatus.Loading;

  useEffect(() => {
    if (decryptState.status === AsyncStatus.Success) {
      onDone?.(decryptState.data);
    }
  }, [onDone, decryptState]);

  const handleSubmit: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    if (decrypting) return;

    const { passwordInput } = evt.target as HTMLFormElement & {
      passwordInput: HTMLInputElement;
    };

    const password = passwordInput.value;

    if (!password) return;
    decryptFile(password).then(
      () => {
        if (alive()) {
          passwordInput.value = '';
        }
      },
      () => undefined
    );
  };

  return (
    <SettingTile>
      <Box as="form" onSubmit={handleSubmit} direction="Column" gap="100">
        <Box gap="200" alignItems="End">
          <Box grow="Yes" direction="Column" gap="100">
            <Text id={`${id}password`} size="L400">
              Password
            </Text>
            <PasswordInput
              aria-labelledby={`${id}password`}
              name="passwordInput"
              size="400"
              variant="Secondary"
              radii="300"
              required
              autoFocus
              readOnly={decrypting}
            />
          </Box>
          <Button
            type="submit"
            size="400"
            variant="Secondary"
            fill="Soft"
            outlined
            radii="300"
            disabled={decrypting}
            before={decrypting ? <Spinner size="200" variant="Secondary" fill="Soft" /> : undefined}
          >
            <Text as="span" size="B400">
              Decrypt
            </Text>
          </Button>
        </Box>
        {decryptState.status === AsyncStatus.Error && (
          <Text size="T200" style={{ color: color.Critical.Main }}>
            <b>{failure(decryptState.error)}</b>
          </Text>
        )}
      </Box>
    </SettingTile>
  );
}

function ImportKeysTile() {
  const [file, setFile] = useState<File>();
  const [imported, setImported] = useState<ImportedKeys>();
  const pickFile = useFilePicker(
    useCallback((picked: File) => {
      setImported(undefined);
      setFile(picked);
    }, [])
  );

  const handleDone = useCallback((result: ImportedKeys) => {
    setImported(result);
    setFile(undefined);
  }, []);

  return (
    <>
      <SettingTile
        title="Import Messages Data"
        description="Load password protected copy of encryption data from device to decrypt your messages."
        after={
          <Box>
            {file ? (
              <Button
                style={{ maxWidth: toRem(200) }}
                type="button"
                onClick={() => setFile(undefined)}
                size="300"
                variant="Warning"
                fill="Solid"
                radii="300"
                before={<Icon size="100" src={Icons.File} filled />}
                after={<Icon size="100" src={Icons.Cross} />}
              >
                <Text as="span" size="B300" truncate>
                  {file.name}
                </Text>
              </Button>
            ) : (
              <Button
                type="button"
                onClick={() => pickFile('text/plain')}
                size="300"
                variant="Secondary"
                fill="Soft"
                outlined
                radii="300"
                before={<Icon size="100" src={Icons.ArrowRight} />}
              >
                <Text as="span" size="B300">
                  Import
                </Text>
              </Button>
            )}
          </Box>
        }
      />
      {file && <ImportKeys file={file} onDone={handleDone} />}
      {imported && (
        <SettingTile>
          <Text size="T200" data-testid="keys-imported">
            {imported.imported === 1
              ? 'Imported 1 new key'
              : `Imported ${imported.imported} new keys`}
            {` of ${imported.total} in the file.`}
          </Text>
        </SettingTile>
      )}
    </>
  );
}

export function LocalBackup() {
  return (
    <Box direction="Column" gap="100" data-testid="local-backup">
      <Text size="L400">Local Backup</Text>
      <SequenceCard
        className={SequenceCardStyle}
        variant="SurfaceVariant"
        direction="Column"
        gap="400"
      >
        <ExportKeysTile />
      </SequenceCard>
      <SequenceCard
        className={SequenceCardStyle}
        variant="SurfaceVariant"
        direction="Column"
        gap="400"
      >
        <ImportKeysTile />
      </SequenceCard>
    </Box>
  );
}
