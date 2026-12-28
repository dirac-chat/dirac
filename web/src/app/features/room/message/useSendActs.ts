import { useCallback, useLayoutEffect, useRef } from 'react';
import { BackendError } from '../../../../backend/client';
import { useCommand } from '../../../../backend/hooks';
import type { EventItem, Focus } from '../../../../backend/protocol.gen';
import { usePushNotice } from '../../../hooks/useNotice';
import { wasCancelled } from '../../../utils/quietRetry';
import { canResend, failedState, unsentState } from './sendStatus';

/** An item, and the timeline it is found in. */
export type InTimeline = {
  roomId: string;
  focus: Focus;
  showHidden: boolean;
  item: EventItem;
};

const SEND_QUEUE = 'mxc://send-queue.localhost/';

/** Whether its file is still on its way to the homeserver. */
export const isUploading = (item: EventItem): boolean => {
  const state = unsentState(item);
  if (!state) return false;
  if (state.t === 'pending' && state.progress) return true;
  const { body } = item;
  if (body.t !== 'message' && body.t !== 'sticker') return false;
  const content = body.content as { url?: unknown; file?: { url?: unknown } | null } | null;
  const url = content?.file?.url ?? content?.url;
  return typeof url === 'string' && url.startsWith(SEND_QUEUE);
};

/** Sends an item again, or calls it back, for as long as it is not sent. */
export const useSendActs = ({ roomId, focus, showHidden, item }: InTimeline) => {
  const command = useCommand();
  const pushNotice = usePushNotice();
  const latest = useRef(item);
  useLayoutEffect(() => {
    latest.current = item;
  }, [item]);
  /** What was asked for once is not asked for again before its answer. */
  const asking = useRef(new Set<'retry' | 'cancel'>());

  const ask = useCallback(
    async (what: 'retry' | 'cancel', act: () => Promise<unknown>, failure: string) => {
      const { current: asked } = asking;
      if (asked.has(what)) return;
      asked.add(what);
      try {
        await act();
      } catch (error) {
        // The room was left, or the page is going.
        if (!wasCancelled(error)) pushNotice(failure, 'error');
      } finally {
        asked.delete(what);
      }
    },
    [pushNotice]
  );
  const place = { roomId, focus, showHidden, itemId: item.id };

  const retry = () => {
    if (!canResend(latest.current)) return;
    ask(
      'retry',
      () =>
        command('timeline.retry', place).catch((error) => {
          // Called back meanwhile: it is gone, as was asked for.
          if (!(error instanceof BackendError && error.code === 'not_found')) throw error;
        }),
      'Failed to resend the message'
    );
  };
  const cancel = () => {
    if (!unsentState(latest.current) && !failedState(latest.current)) return;
    ask(
      'cancel',
      async () => {
        const { cancelled } = await command('timeline.cancel', place);
        if (!cancelled) pushNotice('Too late to cancel: the message was already being sent');
      },
      'Failed to cancel the message'
    );
  };
  return { retry, cancel };
};
