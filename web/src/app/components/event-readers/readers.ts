import { useEffect, useMemo, useState } from 'react';
import { Focus } from '../../../backend/protocol.gen';
import { useAccount, useCommand, useStreamList } from '../../../backend/hooks';
import { useSetting } from '../../state/hooks/settings';
import { settingsAtom } from '../../state/settings';
import { readersFocus, receiptKey } from './readerKeys';

/**
 * Everyone who has read an event or anything after it, the account
 * included, as the backend has their receipts. Asked again whenever the
 * live timeline's receipts change, whatever part of the room is on screen.
 */
export const useEventReaders = (
  roomId: string,
  eventId: string | undefined,
  focus: Focus
): string[] => {
  const account = useAccount();
  const command = useCommand();
  const [showHiddenEvents] = useSetting(settingsAtom, 'showHiddenEvents');
  const live = useMemo(() => readersFocus(focus), [focus]);
  // The room's live stream is the one the timeline mostly shows already.
  const items = useStreamList(
    'timeline',
    { roomId, focus: live, showHidden: showHiddenEvents },
    account
  );
  const changed = useMemo(() => receiptKey(items), [items]);
  const [readers, setReaders] = useState<string[]>([]);

  useEffect(() => {
    if (!eventId) {
      setReaders([]);
      return undefined;
    }
    let current = true;
    command('event.readers', { roomId, eventId, focus: live })
      .then((userIds) => {
        if (current) setReaders(userIds);
      })
      .catch(() => undefined);
    return () => {
      current = false;
    };
  }, [command, roomId, eventId, live, changed]);

  return readers;
};
