import React, { ReactNode } from 'react';
import { Box, Icon, Icons, IconSrc, Text, color, config } from 'folds';

type NoteProps = {
  icon?: IconSrc;
  /** Something is wrong with it, more than that it cannot be read. */
  fault?: boolean;
  children: ReactNode;
};

/** What stands in the place of a message that has nothing to show, within its line. */
export function MessageNote({ icon = Icons.Warning, fault, children }: NoteProps) {
  return (
    <Box
      as="span"
      alignItems="Center"
      gap="100"
      style={{
        color: fault ? color.Critical.Main : color.Warning.Main,
        opacity: config.opacity.P300,
      }}
    >
      <Icon size="50" src={icon} />
      <i>{children}</i>
    </Box>
  );
}

export function MessageDeletedContent({ reason }: { reason?: unknown }) {
  const said = 'This message has been deleted';
  return (
    <MessageNote icon={Icons.Delete}>
      {typeof reason === 'string' && reason ? `${said}. ${reason}` : said}
    </MessageNote>
  );
}

export function MessageUnsupportedContent() {
  return <MessageNote fault>Dirac doesn’t support this type of message.</MessageNote>;
}

export function MessageFailedContent() {
  return <MessageNote fault>Preview unavailable</MessageNote>;
}

export function MessageBrokenContent() {
  return <MessageNote fault>Dirac can’t read this message.</MessageNote>;
}

/** Why a message cannot be read, by the cause the backend names. */
const UTD_REASONS = new Map([
  ['sentBeforeWeJoined', 'This message was sent before you joined the room.'],
  ['verificationViolation', 'The sender’s identity has changed since you verified them.'],
  ['unsignedDevice', 'The sender’s device isn’t trusted.'],
  ['unknownDevice', 'Dirac doesn’t recognize the sender’s device.'],
  [
    'historicalMessageAndBackupIsDisabled',
    'This message was sent before you signed in. No key backup is available.',
  ],
  [
    'historicalMessageAndDeviceIsUnverified',
    'This message was sent before you signed in. Verify this device to try to recover the key from your backup.',
  ],
  [
    'withheldForUnverifiedOrInsecureDevice',
    'The sender withheld the key because this device isn’t verified.',
  ],
  ['withheldBySender', 'The sender withheld the key to this message.'],
]);

export function UtdContent({ cause }: { cause: string }) {
  return (
    <MessageNote icon={Icons.Lock}>
      {UTD_REASONS.get(cause) ?? 'This device doesn’t have the key to read this message yet.'}
    </MessageNote>
  );
}

type RedactedContentProps = {
  reason?: unknown;
  /** The words of the message, where this device kept them and they are asked for. */
  cachedBody?: string;
  cachedMsgtype?: string;
};

export function RedactedContent({ reason, cachedBody, cachedMsgtype }: RedactedContentProps) {
  const kind = cachedMsgtype?.replace('m.', '');
  // Anything but words says what it was: "[image] boat.png".
  const kept = kind && kind !== 'text' ? `[${kind}] ${cachedBody ?? ''}` : cachedBody;
  return (
    <Box direction="Column" gap="100">
      {kept && (
        <Text style={{ color: '#e53935', opacity: 0.8, textDecoration: 'line-through' }}>
          {kept}
        </Text>
      )}
      <Text>
        <MessageDeletedContent reason={reason} />
      </Text>
    </Box>
  );
}
