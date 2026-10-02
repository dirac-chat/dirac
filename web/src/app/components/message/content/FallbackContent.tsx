import { Box, Icon, Icons, Text, as, color, config } from 'folds';
import React from 'react';
import { DecryptionFailureCode } from 'matrix-js-sdk/lib/crypto-api';

const warningStyle = { color: color.Warning.Main, opacity: config.opacity.P300 };
const criticalStyle = { color: color.Critical.Main, opacity: config.opacity.P300 };

const getDecryptionFailureMessage = (
  reason: DecryptionFailureCode | null | undefined,
  pending = false
) => {
  switch (reason) {
    case DecryptionFailureCode.MEGOLM_KEY_WITHHELD_FOR_UNVERIFIED_DEVICE:
      return 'Sender withheld the room key because this device is unverified.';
    case DecryptionFailureCode.MEGOLM_KEY_WITHHELD:
      return 'Sender withheld the room key.';
    case DecryptionFailureCode.HISTORICAL_MESSAGE_NO_KEY_BACKUP:
      return 'This message predates this login and no server backup is available.';
    case DecryptionFailureCode.HISTORICAL_MESSAGE_BACKUP_UNCONFIGURED:
      return 'This message predates this login and backup recovery is not configured on this device.';
    case DecryptionFailureCode.HISTORICAL_MESSAGE_WORKING_BACKUP:
      return 'Backup recovery is configured; this message is waiting for the key.';
    case DecryptionFailureCode.MEGOLM_UNKNOWN_INBOUND_SESSION_ID:
      return pending
        ? 'This device does not yet have the room key for this message.'
        : 'This device does not have the room key for this message.';
    case DecryptionFailureCode.OLM_UNKNOWN_MESSAGE_INDEX:
      return 'This device is missing the key material for this message index.';
    case DecryptionFailureCode.UNSIGNED_SENDER_DEVICE:
      return 'The sender device is not trusted.';
    case DecryptionFailureCode.UNKNOWN_SENDER_DEVICE:
      return 'The sender device is unknown.';
    case DecryptionFailureCode.SENDER_IDENTITY_PREVIOUSLY_VERIFIED:
      return 'The sender identity changed after previously being verified.';
    default:
      return pending ? 'This message is not decrypted yet' : 'Unable to decrypt message';
  }
};

export const MessageDeletedContent = as<'div', { children?: never; reason?: string }>(
  ({ reason, ...props }, ref) => (
    <Box as="span" alignItems="Center" gap="100" style={warningStyle} {...props} ref={ref}>
      <Icon size="50" src={Icons.Delete} />
      {reason ? (
        <i>This message has been deleted. {reason}</i>
      ) : (
        <i>This message has been deleted</i>
      )}
    </Box>
  )
);

export const MessageUnsupportedContent = as<'div', { children?: never }>(({ ...props }, ref) => (
  <Box as="span" alignItems="Center" gap="100" style={criticalStyle} {...props} ref={ref}>
    <Icon size="50" src={Icons.Warning} />
    <i>Unsupported message</i>
  </Box>
));

export const MessageFailedContent = as<'div', { children?: never }>(({ ...props }, ref) => (
  <Box as="span" alignItems="Center" gap="100" style={criticalStyle} {...props} ref={ref}>
    <Icon size="50" src={Icons.Warning} />
    <i>Failed to load message</i>
  </Box>
));

export const MessageBadEncryptedContent = as<
  'div',
  { children?: never; reason?: DecryptionFailureCode | null }
>(({ reason, ...props }, ref) => (
  <Box as="span" alignItems="Center" gap="100" style={warningStyle} {...props} ref={ref}>
    <Icon size="50" src={Icons.Lock} />
    <i>{getDecryptionFailureMessage(reason)}</i>
  </Box>
));

export const MessageNotDecryptedContent = as<
  'div',
  { children?: never; reason?: DecryptionFailureCode | null }
>(({ reason, ...props }, ref) => (
  <Box as="span" alignItems="Center" gap="100" style={warningStyle} {...props} ref={ref}>
    <Icon size="50" src={Icons.Lock} />
    <i>{getDecryptionFailureMessage(reason, true)}</i>
  </Box>
));

/** Why an event could not be decrypted, in the backend's words. */
const getUtdMessage = (cause: string): string => {
  switch (cause) {
    case 'sentBeforeWeJoined':
      return 'This message was sent before you joined the room.';
    case 'verificationViolation':
      return 'The sender identity changed after previously being verified.';
    case 'unsignedDevice':
      return 'The sender device is not trusted.';
    case 'unknownDevice':
      return 'The sender device is unknown.';
    case 'historicalMessageAndBackupIsDisabled':
      return 'This message predates this login and no server backup is available.';
    case 'historicalMessageAndDeviceIsUnverified':
      return 'This message predates this login. Verify this device to load it from the backup.';
    case 'withheldForUnverifiedOrInsecureDevice':
      return 'Sender withheld the room key because this device is unverified.';
    case 'withheldBySender':
      return 'Sender withheld the room key.';
    default:
      return 'This device does not yet have the room key for this message.';
  }
};

export const UtdContent = as<'div', { children?: never; cause: string }>(
  ({ cause, ...props }, ref) => (
    <Box as="span" alignItems="Center" gap="100" style={warningStyle} {...props} ref={ref}>
      <Icon size="50" src={Icons.Lock} />
      <i>{getUtdMessage(cause)}</i>
    </Box>
  )
);

export const MessageBrokenContent = as<'div', { children?: never }>(({ ...props }, ref) => (
  <Box as="span" alignItems="Center" gap="100" style={criticalStyle} {...props} ref={ref}>
    <Icon size="50" src={Icons.Warning} />
    <i>Broken message</i>
  </Box>
));

export const MessageEmptyContent = as<'div', { children?: never }>(({ ...props }, ref) => (
  <Box as="span" alignItems="Center" gap="100" style={criticalStyle} {...props} ref={ref}>
    <Icon size="50" src={Icons.Warning} />
    <i>Empty message</i>
  </Box>
));

export const MessageEditedContent = as<'span', { children?: never }>(({ ...props }, ref) => (
  <Text as="span" size="T200" priority="300" {...props} ref={ref}>
    {' (edited)'}
  </Text>
));
