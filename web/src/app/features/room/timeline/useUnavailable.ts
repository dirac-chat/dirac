import { RefObject, useEffect, useEffectEvent, useRef } from 'react';
import { useStreamError, useStreamStatus } from '../../../../backend/hooks';
import type { BackendError } from '../../../../backend/client';
import { usePushNotice } from '../../../hooks/useNotice';
import { onceStaying } from '../../../state/leftRoom';
import { failureText } from '../../../utils/failureText';
import { wasCancelled } from '../../../utils/quietRetry';

/** Whether the message is gone, or not for this account, and not only out of reach now. */
export const isOutOfReach = ({ code, errcode }: Pick<BackendError, 'code' | 'errcode'>): boolean =>
  code === 'not_found' ||
  code === 'bad_request' ||
  errcode === 'M_NOT_FOUND' ||
  errcode === 'M_FORBIDDEN';

type UnavailableOptions = {
  status: ReturnType<typeof useStreamStatus>;
  error: ReturnType<typeof useStreamError>;
  /** The view was put where it opens: what it shows then stays, whatever comes after it. */
  isPlaced: boolean;
  /** The message this is a timeline around. */
  focusedEventId: string | undefined;
  inThread: boolean;
  scrollRef: RefObject<HTMLElement | null>;
  onJumpToLatest: () => void;
  /** Gives up the edit that waits for the message, and says so. Says whether there is one. */
  giveUpEditOf: (eventId: string) => boolean;
};

/**
 * Tells why there are no messages, if none were ever shown. Instead of those
 * around one the newest are shown; a thread is tried again by itself.
 */
export const useUnavailable = (options: UnavailableOptions): void => {
  const { status, error, isPlaced, focusedEventId, inThread, scrollRef, onJumpToLatest } = options;
  const { giveUpEditOf } = options;
  const pushNotice = usePushNotice();
  const isRefused = status === 'ended' && !isPlaced;

  const showLatest = useEffectEvent((eventId: string) => {
    onJumpToLatest();
    if (wasCancelled(error)) return;
    if (!error || !isOutOfReach(error)) {
      pushNotice(failureText('The message could not be shown', error), 'error');
    } else if (!giveUpEditOf(eventId)) {
      pushNotice('The message could not be found.', 'error');
    }
  });
  useEffect(() => {
    if (!isRefused || focusedEventId === undefined) return undefined;
    // Not while another room is on its way: this one's address stays out of it.
    return onceStaying(scrollRef.current, () => showLatest(focusedEventId));
  }, [isRefused, focusedEventId, scrollRef]);

  const isToldRef = useRef(false);
  useEffect(() => {
    if (!isRefused || !inThread || isToldRef.current || wasCancelled(error)) return;
    isToldRef.current = true;
    pushNotice(failureText('The thread could not be opened', error), 'error');
  }, [isRefused, inThread, error, pushNotice]);
};
