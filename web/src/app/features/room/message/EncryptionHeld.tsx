import React from 'react';
import { Box, Icon, Icons, Text } from 'folds';
import { EncryptionHold } from '../../../../backend/protocol.gen';
import * as css from './styles.css';

/** What a message not sent yet because of its room's encryption says. */
export const encryptionHoldText = (hold: EncryptionHold): string => {
  switch (hold) {
    case 'storage':
      return "Not sent yet: this device's storage cannot be read, trying again";
    case 'checking':
      return 'Not sent yet: checking whether this room is encrypted, trying again';
    case 'waiting':
      return "Not sent yet: waiting for this room's encryption";
    case 'refused':
      return 'Not sent yet: this room must be encrypted, and only a room administrator can turn encryption on';
    case 'reattach':
      return 'Not sent: this room is encrypted now, and the file went up unencrypted. Delete this and attach it again';
    default:
      return 'Not sent yet';
  }
};

type EncryptionHeldProps = {
  hold: EncryptionHold;
  resend: () => void;
  discard: () => void;
};

/**
 * A message the backend has not sent yet because its room's encryption is
 * not settled. It never goes unencrypted to a room that must be encrypted,
 * and it never asks: the backend tries again by itself, and it goes once the
 * room's encryption is settled. Retry only tries again now.
 */
export function EncryptionHeld({ hold, resend, discard }: EncryptionHeldProps) {
  return (
    <Box
      className={
        hold === 'refused' || hold === 'reattach' ? css.MessageFailedToSend : css.MessageRetrying
      }
      alignItems="Center"
      gap="200"
      wrap="Wrap"
    >
      <Box alignItems="Center" gap="100" shrink="No">
        <Icon size="50" src={Icons.Lock} />
        <Text as="span" size="T200">
          {encryptionHoldText(hold)}
        </Text>
      </Box>
      <Box className={css.MessageFailedToSendActions} alignItems="Center" gap="400" shrink="No">
        <button className={css.MessageFailedToSendAction} type="button" onClick={resend}>
          <Text as="span" size="T200">
            Retry
          </Text>
        </button>
        <button className={css.MessageFailedToSendAction} type="button" onClick={discard}>
          <Text as="span" size="T200">
            Delete
          </Text>
        </button>
      </Box>
    </Box>
  );
}
