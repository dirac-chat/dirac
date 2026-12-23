import React, { ReactNode } from 'react';
import { Box, Icon, Icons, IconSrc, Text, config } from 'folds';

type NoteProps = {
  icon?: IconSrc;
  children: ReactNode;
};

/** What stands in the place of a message that has nothing to show, within its line. */
export function MessageNote({ icon = Icons.Warning, children }: NoteProps) {
  return (
    <span style={{ opacity: config.opacity.P300 }}>
      <Icon
        size="50"
        src={icon}
        style={{ marginRight: config.space.S100, verticalAlign: '-3px' }}
      />
      <i>{children}</i>
    </span>
  );
}

export function MessageDeletedContent({ reason }: { reason?: unknown }) {
  const why = typeof reason === 'string' ? reason.trim() : '';
  return (
    <MessageNote icon={Icons.Delete}>
      {why ? `This message has been deleted. ${why}` : 'This message has been deleted'}
    </MessageNote>
  );
}

export function MessageUnsupportedContent() {
  return <MessageNote>Unsupported message</MessageNote>;
}

export function MessageFailedContent() {
  return <MessageNote>Failed to load message</MessageNote>;
}

export function MessageBrokenContent() {
  return <MessageNote>Broken message</MessageNote>;
}

/** Why a message cannot be read, by the cause the backend names. */
const UTD_REASONS = new Map([
  [
    'sentBeforeWeJoined',
    'This message was sent before you joined the room, so this device has no room key for it.',
  ],
  [
    'verificationViolation',
    'The sender was verified and their identity has changed since, so this message is not shown.',
  ],
  ['unsignedDevice', 'This message was sent from a device its owner has not verified.'],
  ['unknownDevice', 'This message was sent from an unknown or deleted device.'],
  [
    'historicalMessageAndBackupIsDisabled',
    'This message predates this login, and there is no key backup to read it from.',
  ],
  [
    'historicalMessageAndDeviceIsUnverified',
    'Verify this device to read messages from before this login.',
  ],
  [
    'withheldForUnverifiedOrInsecureDevice',
    'Sender withheld the room key because this device is unverified.',
  ],
  ['withheldBySender', 'Sender withheld the room key for this message.'],
]);

export function UtdContent({ cause }: { cause: string }) {
  return (
    <MessageNote icon={Icons.Lock}>
      {UTD_REASONS.get(cause) ?? 'This device does not yet have the room key for this message.'}
    </MessageNote>
  );
}

/** What a message that was a file was, where no words of it are kept. */
const MEDIA_NAMES = new Map([
  ['m.image', 'Image'],
  ['m.video', 'Video'],
  ['m.audio', 'Audio'],
  ['m.file', 'File'],
  ['m.location', 'Location'],
]);

type RedactedContentProps = {
  reason?: unknown;
  /** The words of the message, where this device kept them and they are asked for. */
  cachedBody?: string;
  cachedMsgtype?: string;
};

export function RedactedContent({ reason, cachedBody, cachedMsgtype }: RedactedContentProps) {
  const media = cachedMsgtype && MEDIA_NAMES.get(cachedMsgtype);
  return (
    <Box direction="Column" gap="100">
      <Text>
        <MessageDeletedContent reason={reason} />
      </Text>
      {(cachedBody || media) && (
        <Text
          priority="300"
          style={{
            textDecoration: 'line-through',
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
          }}
        >
          {cachedBody || media}
        </Text>
      )}
    </Box>
  );
}
