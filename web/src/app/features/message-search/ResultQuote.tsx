import React, { MouseEvent } from 'react';
import { useAccount, useCommand } from '../../../backend/hooks';
import { BackendError } from '../../../backend/client';
import type { Embedded } from '../../../backend/protocol.gen';
import { EmbeddedReply } from '../../components/message';
import { useIgnoredUsers } from '../../hooks/useIgnoredUsers';
import { useKeptRead } from '../../hooks/useKeptRead';
import type { SenderLook } from '../../hooks/usePowerTags';

const UNAVAILABLE: Embedded = { t: 'unavailable' };

const isGone = (error: unknown): boolean =>
  error instanceof BackendError && (error.code === 'not_found' || error.matrix?.status === 404);

type ResultQuoteProps = {
  roomId: string;
  eventId: string;
  threadRootId?: string;
  senderLook: (userId: string) => SenderLook;
  onOpen: (roomId: string, eventId: string) => void;
};

/** The message a result answers, read as it is now each time the result comes up. */
export function ResultQuote({
  roomId,
  eventId,
  threadRootId,
  senderLook,
  onOpen,
}: ResultQuoteProps) {
  const account = useAccount();
  const command = useCommand();
  const ignored = useIgnoredUsers();
  const { data, error } = useKeptRead<Embedded>({
    view: ['search-quote', account, roomId, eventId],
    revision: ignored,
    read: async () => {
      try {
        const item = await command('event.item', { roomId, eventId, fresh: true });
        return { t: 'ready', event: { ...item, local: false, failed: false } };
      } catch (failure) {
        if (isGone(failure)) return UNAVAILABLE;
        throw failure;
      }
    },
  });

  let quoted: Embedded = data ?? (error ? UNAVAILABLE : { t: 'loading' });
  // Whoever is ignored from now on goes at once, not with the next answer.
  if (quoted.t === 'ready' && ignored.includes(quoted.event.sender)) quoted = UNAVAILABLE;

  const open = (evt: MouseEvent) => {
    const pressed = evt.currentTarget.getAttribute('data-event-id');
    if (pressed) onOpen(roomId, pressed);
  };
  return (
    <EmbeddedReply
      roomId={roomId}
      reply={{ eventId, event: quoted }}
      threadRootId={threadRootId}
      senderLook={senderLook}
      onClick={open}
    />
  );
}
