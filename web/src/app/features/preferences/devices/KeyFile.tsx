import React, { FormEventHandler, useState } from 'react';
import { Box, Text } from 'folds';
import { BackendError } from '../../../../backend/client';
import type { ImportedKeys } from '../../../../backend/protocol.gen';
import { useAccount, useBackend, useCommand } from '../../../../backend/hooks';
import { PasswordInput } from '../../../components/password-input';
import { backendRuns } from '../../../host/ways';
import { saveFile } from '../../../utils/desktop';
import { selectFile } from '../../../utils/dom';
import { nativeSaveMade } from '../../../utils/nativeSave';
import { RecoveryDialog } from '../../recovery/RecoveryDialogs';
import { Act } from '../controls';
import { Problem, useAct } from '../useAct';

const FILE_NAME = 'dirac-keys.txt';

const failureOf = (error: unknown): Error => {
  if (error instanceof BackendError && error.code === 'timeout') {
    return new Error('This took too long and was stopped. Try again.');
  }
  if (error instanceof BackendError && error.code === 'bad_request') {
    // The file opens with its password or not at all.
    return new Error(
      error.message.startsWith('wrong passphrase')
        ? 'That is not the password of this file, or the file is damaged.'
        : 'This file is not an export of message keys.'
    );
  }
  return error instanceof Error ? error : new Error(String(error));
};

function Password({
  label,
  value,
  problem,
  onChange,
}: {
  label: string;
  value: string;
  problem?: string;
  onChange: (value: string) => void;
}) {
  return (
    <Box direction="Column" gap="100">
      <Text size="L400" aria-hidden>
        {label}
      </Text>
      <PasswordInput
        size="400"
        variant="SurfaceVariant"
        aria-label={label}
        aria-invalid={!!problem || undefined}
        autoComplete="new-password"
        value={value}
        onChange={(evt: React.ChangeEvent<HTMLInputElement>) => onChange(evt.target.value)}
      />
      <Problem>{problem}</Problem>
    </Box>
  );
}

/** Saves the message keys of this device as a file that a password protects. */
export function ExportKeys({ onClose }: { onClose: () => void }) {
  const command = useCommand();
  const exporting = useAct();
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [asked, setAsked] = useState(false);
  const [done, setDone] = useState(false);
  const differs = password !== again;

  const write = async () => {
    // In the app the backend writes the file itself, and the page never holds the keys.
    const saved =
      backendRuns() === 'app'
        ? await nativeSaveMade(
            (file) => command('crypto.exportKeys', { passphrase: password, into: file }),
            FILE_NAME
          )
        : await command('crypto.exportKeys', { passphrase: password }).then(({ data }) => {
            if (data === undefined) throw new Error('The export is missing.');
            return saveFile(new Blob([data], { type: 'text/plain' }), FILE_NAME, { secret: true });
          });
    // Closing the system's dialog saves nothing, and is no failure.
    if (saved === 'dismissed') return;
    // Another password typed meanwhile is not that of the file.
    setPassword((now) => (now === password ? '' : now));
    setAgain((now) => (now === password ? '' : now));
    setAsked(false);
    setDone(true);
  };
  const submit: FormEventHandler = (evt) => {
    evt.preventDefault();
    setAsked(true);
    setDone(false);
    if (!password || differs) return;
    exporting.run(() =>
      write().catch((error) => {
        throw failureOf(error);
      })
    );
  };
  return (
    <RecoveryDialog title="Export Message Keys" onClose={onClose} testId="export-keys">
      <Box as="form" direction="Column" gap="400" onSubmit={submit}>
        <Text size="T300">
          Whoever has the file and its password can read your encrypted messages.
        </Text>
        <Password label="New password" value={password} onChange={setPassword} />
        <Password
          label="The password again"
          value={again}
          problem={asked && differs ? 'The two passwords differ.' : undefined}
          onChange={setAgain}
        />
        <Problem>{exporting.problem}</Problem>
        {done && (
          <Text size="T300" role="status">
            Saved.
          </Text>
        )}
        <Box justifyContent="End">
          <Act submit tone="Primary" busy={exporting.busy} disabled={!password}>
            Export
          </Act>
        </Box>
      </Box>
    </RecoveryDialog>
  );
}

const importedWords = ({ imported, total }: ImportedKeys): string =>
  `Imported ${imported.toLocaleString()} new ${
    imported === 1 ? 'key' : 'keys'
  } of ${total.toLocaleString()} in the file.`;

/** Reads message keys from a file that this or another Matrix app made. */
export function ImportKeys({ onClose }: { onClose: () => void }) {
  const backend = useBackend();
  const account = useAccount();
  const command = useCommand();
  const importing = useAct();
  const [file, setFile] = useState<File>();
  const [password, setPassword] = useState('');
  const [done, setDone] = useState<ImportedKeys>();

  const choose = async () => {
    const chosen = await selectFile('text/*');
    if (!chosen) return;
    setFile(chosen);
    setDone(undefined);
  };
  const read = async (from: File) => {
    // The file is handed over anew at each try: it is used once.
    const ref = await backend.stage(from, account);
    try {
      setDone(await command('crypto.importKeys', { passphrase: password, file: ref }));
      // Another file chosen meanwhile is still to be read.
      setFile((now) => (now === from ? undefined : now));
      setPassword((now) => (now === password ? '' : now));
    } catch (error) {
      throw failureOf(error);
    } finally {
      backend.discard(ref, account);
    }
  };
  const submit: FormEventHandler = (evt) => {
    evt.preventDefault();
    if (file && password) importing.run(() => read(file));
  };
  return (
    <RecoveryDialog title="Import Message Keys" onClose={onClose} testId="import-keys">
      <Box as="form" direction="Column" gap="400" onSubmit={submit}>
        <Text size="T300">From a file that Dirac or another Matrix app exported.</Text>
        <Box gap="200" alignItems="Center" wrap="Wrap">
          <Act onClick={() => choose().catch(() => undefined)}>
            {file ? 'Choose another file' : 'Choose a file'}
          </Act>
          <Text size="T300" truncate>
            {file?.name ?? 'No file chosen'}
          </Text>
        </Box>
        <Password label="Password of the file" value={password} onChange={setPassword} />
        <Problem>{importing.problem}</Problem>
        {done && (
          <Text size="T300" role="status">
            {importedWords(done)}
          </Text>
        )}
        <Box justifyContent="End">
          <Act submit tone="Primary" busy={importing.busy} disabled={!file || !password}>
            Import
          </Act>
        </Box>
      </Box>
    </RecoveryDialog>
  );
}
