import React, { useCallback } from 'react';
import type { IndexedRoom } from '../../../backend/protocol.gen';
import { useCommand } from '../../../backend/hooks';
import { Question } from './Question';
import { useAct } from './useAct';
import { useDates } from './useDates';

const counted = (count: number, one: string, many: string) =>
  `${count.toLocaleString()} ${count === 1 ? one : many}`;

const historyWords = ({ history, error }: IndexedRoom): string => {
  switch (history) {
    case 'fetching':
      return 'Fetching older ones.';
    case 'retrying':
      return `Fetching older ones failed and is tried again${error ? `: ${error}` : '.'}`;
    case 'complete':
      return 'Everything is in.';
    case 'incomplete':
      return 'Some older ones could not be fetched.';
    default:
      return 'Only what this device has seen.';
  }
};

const keysWords = ({ waitingForKeys, missing }: IndexedRoom): string | undefined => {
  const words = [
    waitingForKeys > 0 && `${counted(waitingForKeys, 'waits', 'wait')} for a key`,
    missing > 0 && `${missing.toLocaleString()} had no key and were left out`,
  ].filter(Boolean);
  return words.length > 0 ? `${words.join(', ')}.` : undefined;
};

/** How far the index of a room goes, in words. */
export const useIndexWords = (): ((status: IndexedRoom) => string) => {
  const { day } = useDates();
  return useCallback(
    (status) => {
      const { messages, oldest } = status;
      const since = oldest === undefined ? '' : ` back to ${day(oldest)}`;
      return [
        `${counted(messages, 'message', 'messages')}${since}.`,
        historyWords(status),
        keysWords(status),
      ]
        .filter(Boolean)
        .join(' ');
    },
    [day]
  );
};

/** Asks before the index of one room goes. */
export function ForgetIndex({
  roomId,
  name,
  onClose,
}: {
  roomId: string;
  name: string;
  onClose: () => void;
}) {
  const command = useCommand();
  const forgetting = useAct();
  return (
    <Question
      title="Delete This Room's Index?"
      act="Delete"
      doing={forgetting}
      onAct={async () => {
        if (await forgetting.run(() => command('search.forgetRoom', { roomId }))) onClose();
      }}
      onClose={onClose}
    >
      Messages of {name} are then not found any more on this device.
    </Question>
  );
}
