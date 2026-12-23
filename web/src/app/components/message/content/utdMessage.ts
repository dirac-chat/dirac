/** Why an event could not be decrypted, in the backend's words. */
export const getUtdMessage = (cause: string): string => {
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
    // The message itself is broken: no key that may still come opens it.
    case 'malformed':
      return 'This message is damaged and cannot be decrypted.';
    default:
      return 'This device does not yet have the room key for this message.';
  }
};
