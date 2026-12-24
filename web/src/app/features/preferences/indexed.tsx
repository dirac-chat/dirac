import React, { useCallback } from 'react';
import type { IndexUnavailable, IndexedRoom } from '../../../backend/protocol.gen';
import { useCommand } from '../../../backend/hooks';
import { backendRuns } from '../../host/ways';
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

/** Why an index is not used, where it is not for a moment only. */
export const indexProblem = (unavailable: IndexUnavailable | undefined): string | undefined => {
  const again = backendRuns() === 'page' ? 'Reload' : 'Restart';
  switch (unavailable) {
    case 'noStorage':
      return 'This window gives Dirac no place to keep an index, as private windows do.';
    case 'failed':
      return `The index could not be opened. It is kept: ${again.toLowerCase()} Dirac to try again.`;
    case 'unreadable':
      return `The index could not be read. ${again} Dirac to try again, or delete it.`;
    case 'newer':
      return 'A newer version of Dirac made this index. Update Dirac, or delete the index.';
    default:
      return undefined;
  }
};

/** Whether deleting an index is a way out: never where it may only not have opened. */
export const canRemake = (unavailable: IndexUnavailable | undefined): boolean =>
  unavailable === 'unreadable' || unavailable === 'newer';

/** Asks before the whole index of the account goes. */
export function ResetIndex({
  /** Its rooms stay chosen, and their messages are fetched again. */
  keepPicks,
  /** It cannot be read, and neither can the rooms chosen in it. */
  unread,
  onClose,
}: {
  keepPicks: boolean;
  unread?: boolean;
  onClose: () => void;
}) {
  const command = useCommand();
  const resetting = useAct();
  return (
    <Question
      title="Delete the Search Index?"
      act="Delete"
      doing={resetting}
      onAct={async () => {
        if (await resetting.run(() => command('search.reset', { keepPicks }))) onClose();
      }}
      onClose={onClose}
    >
      {keepPicks && !unread
        ? 'Dirac makes it again, and fetches the messages of the rooms you chose once more.'
        : 'Only messages that arrive from then on are found, until you choose rooms again.'}
    </Question>
  );
}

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
      Messages of <bdi>{name}</bdi> are then not found any more on this device.
    </Question>
  );
}
