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
      return 'Fetching older messages…';
    case 'retrying':
      return `Couldn’t fetch older messages. Retrying…${error ? ` ${error}` : ''}`;
    case 'complete':
      return 'Finished fetching message history.';
    case 'incomplete':
      return 'Couldn’t fetch some older messages.';
    default:
      return 'Only messages received on this device.';
  }
};

const keysWords = ({ waitingForKeys, missing }: IndexedRoom): string | undefined => {
  const words = [
    waitingForKeys > 0 && `${counted(waitingForKeys, 'waits', 'wait')} for a key`,
    missing > 0 && `${missing.toLocaleString()} skipped because the keys were missing`,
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
      return 'Dirac can’t store a search index in this window. If you’re browsing privately, try a regular window.';
    case 'failed':
      return `Dirac couldn’t open the index. It’s still saved. ${again} Dirac to try again.`;
    case 'unreadable':
      return `Dirac couldn’t read the index. ${again} Dirac to try again. If this keeps happening, delete and rebuild the index in Settings → Storage.`;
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
        ? 'Dirac will rebuild the index by downloading the message history of your selected rooms again.'
        : 'Only new messages will appear in search until you choose rooms to index again.'}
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
      Search on this device will no longer find indexed messages from <bdi>{name}</bdi>.
    </Question>
  );
}
