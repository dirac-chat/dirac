import { useCallback } from 'react';
import { useSetAtom } from 'jotai';
import { NavigateOptions, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { BESIDE_PARAM } from '../../features/room/beside/besideAddress';
import { showInCallChatAtom } from '../../state/callEmbed';
import { useRooms } from '../useRooms';
import { useSelectedRoom } from './useSelectedRoom';

export const useRoomThreadNavigation = () => {
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const rooms = useRooms();
  const roomId = useSelectedRoom();
  const showInCallChat = useSetAtom(showInCallChatAtom);

  const replaceThread = useCallback(
    (threadRootId?: string, opts?: NavigateOptions) => {
      const next = new URLSearchParams(searchParams);
      if (threadRootId) {
        next.set('thread', threadRootId);
      } else {
        next.delete('thread');
      }

      const search = next.toString();
      navigate(
        {
          pathname: location.pathname,
          search: search ? `?${search}` : '',
        },
        opts
      );
    },
    [navigate, location.pathname, searchParams]
  );

  // A thread opens at its newest replies: a message the address named in
  // the room (the one the way back from a thread leaves there, say) is
  // dropped. Event IDs start with `$`; room IDs and aliases never do.
  // It opens at once: until it is drawn, what is typed goes to the room.
  const openThread = useCallback(
    (threadRootId: string, opts?: NavigateOptions) => {
      const next = new URLSearchParams(searchParams);
      next.set('thread', threadRootId);
      if (showInCallChat(rooms.get(roomId ?? ''))) next.delete(BESIDE_PARAM);
      navigate(
        {
          pathname: location.pathname.replace(/\/(?:%24|\$)[^/]*\/?$/, '/'),
          search: `?${next.toString()}`,
        },
        // Pressed again it is no page of its own, which Back would stop at.
        { replace: searchParams.get('thread') === threadRootId, flushSync: true, ...opts }
      );
    },
    [navigate, location.pathname, searchParams, showInCallChat, rooms, roomId]
  );

  const clearThread = useCallback(
    (opts?: NavigateOptions) => {
      replaceThread(undefined, opts);
    },
    [replaceThread]
  );

  return {
    openThread,
    clearThread,
    replaceThread,
  };
};
