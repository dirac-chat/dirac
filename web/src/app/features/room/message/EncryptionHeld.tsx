import React, { useCallback, useEffect, useState } from 'react';
import { useStore } from 'jotai';
import { Box, Icon, Icons, Text } from 'folds';
import { EncryptionHold, EventItem, Focus } from '../../../../backend/protocol.gen';
import { useAccount, useCommand } from '../../../../backend/hooks';
import { usePushNotice } from '../../../hooks/useNotice';
import { useRooms } from '../../../hooks/useRooms';
import { useRoomNavigate } from '../../../hooks/useRoomNavigate';
import { navigateAfterModalHistory } from '../../../hooks/useModalHistoryClose';
import { Search } from '../../search';
import { stageShareToRoom } from '../../share/stageShare';
import {
  forgetMove,
  moveCancelled,
  rememberMove,
  unfinishedMoveOf,
} from '../../../state/room/movedTexts';
import * as css from './styles.css';

/** What a message held back from a room not known as encrypted says. */
export const encryptionHoldText = (hold: EncryptionHold): string => {
  switch (hold) {
    case 'storage':
      return "Not sent yet: this device's storage cannot be read, trying again";
    case 'finishing':
      return 'Not sent yet: turning on encryption in this room, trying again';
    case 'notOn':
      return 'Not sent: encryption was being turned on in this room and is not on';
    case 'refused':
      return 'Not sent: only a room administrator can turn on encryption in this room';
    default:
      return 'Not sent';
  }
};

/** The text of a held text message, which can move to another room. */
const movableText = (item: EventItem): string | undefined => {
  if (item.body.t !== 'message') return undefined;
  const content = item.body.content as Record<string, unknown> | null;
  const msgtype = content?.msgtype;
  if (msgtype !== 'm.text' && msgtype !== 'm.notice' && msgtype !== 'm.emote') return undefined;
  return typeof content?.body === 'string' ? content.body : undefined;
};

type EncryptionHeldProps = {
  roomId: string;
  focus: Focus;
  item: EventItem;
  hold: EncryptionHold;
  resend: () => void;
  discard: () => void;
};

/**
 * A message the backend held back because the room is not known as encrypted
 * while this device was turning encryption on in it, or creating it
 * encrypted. It never goes unencrypted: it goes once encryption is on (the
 * backend finishes turning it on, or the user does here), moves to the
 * composer of an encrypted room for the user to review and send, or is
 * deleted. A move is written down before the message is cancelled, so that
 * its text survives a reload (see `movedTexts`).
 */
export function EncryptionHeld({
  roomId,
  focus,
  item,
  hold,
  resend,
  discard,
}: EncryptionHeldProps) {
  const command = useCommand();
  const account = useAccount();
  const pushNotice = usePushNotice();
  const rooms = useRooms();
  const store = useStore();
  const { navigateRoom } = useRoomNavigate();
  const [picking, setPicking] = useState(false);
  const [finishing, setFinishing] = useState(false);
  const text = movableText(item);

  const finish = useCallback(() => {
    setFinishing(true);
    command('room.finishEncryption', { roomId })
      .then(() => resend())
      .catch((error) => {
        pushNotice(`Could not turn on encryption: ${(error as Error).message}`);
      })
      .finally(() => setFinishing(false));
  }, [command, roomId, resend, pushNotice]);

  const canTake = useCallback(
    (target: string) => {
      const summary = rooms.get(target);
      return (
        target !== roomId &&
        !!summary &&
        summary.encrypted &&
        !summary.isSpace &&
        summary.membership === 'joined'
      );
    },
    [rooms, roomId]
  );

  const move = useCallback(
    async (target: string) => {
      if (!text || !canTake(target)) return;
      const moving = rememberMove({ account, from: roomId, txnId: item.txnId, to: target, text });
      const { cancelled } = await command('timeline.cancel', {
        roomId,
        focus,
        itemId: item.id,
      }).catch((error) => {
        // Not cancelled: the message stays where it is, and nothing moves.
        forgetMove(moving.id);
        throw error;
      });
      if (!cancelled) {
        forgetMove(moving.id);
        setPicking(false);
        pushNotice('Too late to move: the message was already being sent');
        return;
      }
      moveCancelled(moving.id);
      stageShareToRoom(store, account, target, { files: [], text });
      navigateAfterModalHistory(() => {
        setPicking(false);
        navigateRoom(target);
      });
    },
    [text, canTake, account, command, roomId, focus, item, store, navigateRoom, pushNotice]
  );

  // A move of this message cut off before the message was cancelled: its
  // text is in the other room's composer already, so the move is finished.
  useEffect(() => {
    const unfinished = item.txnId ? unfinishedMoveOf(account, item.txnId) : undefined;
    if (!unfinished) return;
    command('timeline.cancel', { roomId, focus, itemId: item.id })
      .then(({ cancelled }) => {
        if (cancelled) moveCancelled(unfinished.id);
        else forgetMove(unfinished.id);
      })
      .catch(() => {});
  }, [account, command, roomId, focus, item.id, item.txnId]);

  const userCanFinish = hold !== 'storage';

  return (
    <Box className={css.MessageFailedToSend} alignItems="Center" gap="200" wrap="Wrap">
      <Box alignItems="Center" gap="100" shrink="No">
        <Icon size="50" src={Icons.Lock} />
        <Text as="span" size="T200">
          {encryptionHoldText(hold)}
        </Text>
      </Box>
      <Box className={css.MessageFailedToSendActions} alignItems="Center" gap="400" shrink="No">
        {userCanFinish ? (
          <button
            className={css.MessageFailedToSendAction}
            type="button"
            onClick={finish}
            disabled={finishing}
          >
            <Text as="span" size="T200">
              Finish enabling encryption
            </Text>
          </button>
        ) : (
          <button className={css.MessageFailedToSendAction} type="button" onClick={resend}>
            <Text as="span" size="T200">
              Retry
            </Text>
          </button>
        )}
        {userCanFinish && text !== undefined && (
          <button
            className={css.MessageFailedToSendAction}
            type="button"
            onClick={() => setPicking(true)}
          >
            <Text as="span" size="T200">
              Move to an encrypted room
            </Text>
          </button>
        )}
        <button className={css.MessageFailedToSendAction} type="button" onClick={discard}>
          <Text as="span" size="T200">
            Delete
          </Text>
        </button>
      </Box>
      {picking && (
        <Search
          requestClose={() => setPicking(false)}
          onSelectRoom={(target) => {
            move(target).catch((error) => {
              pushNotice(`Could not move the message: ${(error as Error).message}`);
            });
          }}
          filterRoom={canTake}
          placeholder="Move to an encrypted room…"
        />
      )}
    </Box>
  );
}
