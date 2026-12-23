import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { useParams } from 'react-router-dom';
import { useAccount, useReplica, useSignIn } from '../../../backend/hooks';
import { isRoomAlias } from '../../utils/matrix';
import { useRoomIdForAlias } from '../useRooms';

/** The space the address of the page names, by ID. */
export const useSelectedSpace = (): string | undefined => {
  const { spaceIdOrAlias } = useParams();
  const alias = spaceIdOrAlias && isRoomAlias(spaceIdOrAlias) ? spaceIdOrAlias : undefined;
  const aliasSpaceId = useRoomIdForAlias(alias);

  return alias ? aliasSpaceId : spaceIdOrAlias;
};

/** The space the address names, while the account is in it. */
export const useJoinedSelectedSpace = (): string | undefined => {
  const spaceId = useSelectedSpace() ?? '';
  // Listened to, not opened: the client root keeps the rooms, and the layout,
  // which asks this too, may stand without them.
  const replica = useReplica();
  const account = useAccount();
  const signIn = useSignIn();
  const rooms = useMemo(
    () => replica.store('rooms', {}, account, signIn),
    [replica, account, signIn]
  );
  const subscribe = useCallback(
    (listener: () => void) => rooms.subscribeKey(spaceId, listener),
    [rooms, spaceId]
  );
  const space = useSyncExternalStore(subscribe, () => rooms.get(spaceId));

  return space?.isSpace && space.membership === 'joined' ? space.roomId : undefined;
};
