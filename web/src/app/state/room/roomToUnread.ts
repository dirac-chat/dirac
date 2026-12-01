import { produce } from 'immer';
import { atom, useAtomValue, useSetAtom } from 'jotai';
import {
  ClientEvent,
  EventType,
  IRoomTimelineData,
  MatrixClient,
  MatrixEvent,
  MatrixEventEvent,
  Room,
  RoomEvent,
  SyncState,
} from 'matrix-js-sdk';
import { ReceiptContent, ReceiptType } from 'matrix-js-sdk/lib/@types/read_receipts';
import { useCallback, useEffect } from 'react';
import {
  Membership,
  RoomToUnread,
  UnreadInfo,
  Unread,
  StateEvent,
} from '../../../types/matrix/room';
import {
  getAllParents,
} from '../../utils/room';
import { roomToParentsAtom } from './roomToParents';
import { useStateEventCallback } from '../../hooks/useStateEventCallback';
import { useSyncState } from '../../hooks/useSyncState';
import { useRoomsNotificationPreferencesContext } from '../../hooks/useRoomsNotificationPreferences';
import { useNotificationSettings } from '../../hooks/useNotificationSettings';
import { mDirectAtom } from '../mDirectList';
import { getLocalNotifications, refreshLocalNotifications } from '../../notifications/local';
import { shouldTrackNotificationEvent } from '../../notifications/matrix';

export type RoomToUnreadAction =
  | {
      type: 'RESET';
      unreadInfos: UnreadInfo[];
    }
  | {
      // The whole map, already summed up into the spaces.
      type: 'SET';
      roomToUnread: RoomToUnread;
    }
  | {
      type: 'PUT';
      unreadInfo: UnreadInfo;
    }
  | {
      type: 'DELETE';
      roomId: string;
    };

export const unreadInfoToUnread = (unreadInfo: UnreadInfo): Unread => ({
  highlight: unreadInfo.highlight,
  total: unreadInfo.total,
  from: null,
});

const putUnreadInfo = (
  roomToUnread: RoomToUnread,
  allParents: Set<string>,
  unreadInfo: UnreadInfo
) => {
  const oldUnread = roomToUnread.get(unreadInfo.roomId) ?? { highlight: 0, total: 0, from: null };
  roomToUnread.set(unreadInfo.roomId, unreadInfoToUnread(unreadInfo));

  const newH = unreadInfo.highlight - oldUnread.highlight;
  const newT = unreadInfo.total - oldUnread.total;

  allParents.forEach((parentId) => {
    const oldParentUnread = roomToUnread.get(parentId) ?? { highlight: 0, total: 0, from: null };
    roomToUnread.set(parentId, {
      highlight: (oldParentUnread.highlight += newH),
      total: (oldParentUnread.total += newT),
      from: new Set([...(oldParentUnread.from ?? []), unreadInfo.roomId]),
    });
  });
};

const deleteUnreadInfo = (roomToUnread: RoomToUnread, allParents: Set<string>, roomId: string) => {
  const oldUnread = roomToUnread.get(roomId);
  if (!oldUnread) return;
  roomToUnread.delete(roomId);

  allParents.forEach((parentId) => {
    const oldParentUnread = roomToUnread.get(parentId);
    if (!oldParentUnread) return;
    const newFrom = new Set([...(oldParentUnread.from ?? roomId)]);
    newFrom.delete(roomId);
    if (newFrom.size === 0) {
      roomToUnread.delete(parentId);
      return;
    }
    roomToUnread.set(parentId, {
      highlight: oldParentUnread.highlight - oldUnread.highlight,
      total: oldParentUnread.total - oldUnread.total,
      from: newFrom,
    });
  });
};

export const unreadEqual = (u1: Unread, u2: Unread): boolean => {
  const countEqual =
    u1.highlight === u2.highlight && u1.total === u2.total && !u1.local === !u2.local;

  if (!countEqual) return false;

  const f1 = u1.from;
  const f2 = u2.from;
  if (f1 === null && f2 === null) return true;
  if (f1 === null || f2 === null) return false;

  if (f1.size !== f2.size) return false;

  let fromEqual = true;
  f1?.forEach((item) => {
    if (!f2?.has(item)) {
      fromEqual = false;
    }
  });

  return fromEqual;
};

const baseRoomToUnread = atom<RoomToUnread>(new Map());
export const roomToUnreadAtom = atom<RoomToUnread, [RoomToUnreadAction], undefined>(
  (get) => get(baseRoomToUnread),
  (get, set, action) => {
    if (action.type === 'SET') {
      set(baseRoomToUnread, action.roomToUnread);
      return;
    }
    if (action.type === 'RESET') {
      const draftRoomToUnread: RoomToUnread = new Map();
      action.unreadInfos.forEach((unreadInfo) => {
        putUnreadInfo(
          draftRoomToUnread,
          getAllParents(get(roomToParentsAtom), unreadInfo.roomId),
          unreadInfo
        );
      });
      set(baseRoomToUnread, draftRoomToUnread);
      return;
    }
    if (action.type === 'PUT') {
      const { unreadInfo } = action;
      const currentUnread = get(baseRoomToUnread).get(unreadInfo.roomId);
      if (currentUnread && unreadEqual(currentUnread, unreadInfoToUnread(unreadInfo))) {
        // Do not update if unread data has not changes
        // like total & highlight
        return;
      }
      set(
        baseRoomToUnread,
        produce(get(baseRoomToUnread), (draftRoomToUnread) =>
          putUnreadInfo(
            draftRoomToUnread,
            getAllParents(get(roomToParentsAtom), unreadInfo.roomId),
            unreadInfo
          )
        )
      );
      return;
    }
    if (action.type === 'DELETE' && get(baseRoomToUnread).has(action.roomId)) {
      set(
        baseRoomToUnread,
        produce(get(baseRoomToUnread), (draftRoomToUnread) =>
          deleteUnreadInfo(
            draftRoomToUnread,
            getAllParents(get(roomToParentsAtom), action.roomId),
            action.roomId
          )
        )
      );
    }
  }
);

export const useBindRoomToUnreadAtom = (mx: MatrixClient, unreadAtom: typeof roomToUnreadAtom) => {
  const setUnreadAtom = useSetAtom(unreadAtom);
  const roomsNotificationPreferences = useRoomsNotificationPreferencesContext();
  const notificationSettings = useNotificationSettings();
  const directRooms = useAtomValue(mDirectAtom);
  const getUnreadInfos = useCallback(() => mx.getRooms().filter((room) => !room.isSpaceRoom()).flatMap((room) => {
    const unread = refreshLocalNotifications(mx, room, notificationSettings, directRooms);
    return unread ? [unread] : [];
  }), [mx, notificationSettings, directRooms]);

  /**
   * Whether the room's activity is hidden, straight from the notification
   * policy. It used to be read off the account's push rules, which was both
   * redundant — the policy already hides a muted room's badges and bubbling —
   * and wrong on a device that opted out of syncing the overrides, where the
   * account's mutes deliberately do not apply.
   */
  const isMuted = useCallback(
    (roomId: string) => roomsNotificationPreferences.resolveRoomPolicy(roomId).muted,
    [roomsNotificationPreferences]
  );

  const syncRoomUnread = useCallback(
    (room: Room) => {
      if (room.isSpaceRoom()) return;

      if (isMuted(room.roomId)) {
        getLocalNotifications(mx).remove(room.roomId);
        setUnreadAtom({
          type: 'DELETE',
          roomId: room.roomId,
        });
        return;
      }

      const unreadInfo = refreshLocalNotifications(mx, room, notificationSettings, directRooms);
      if (!unreadInfo) {
        setUnreadAtom({ type: 'DELETE', roomId: room.roomId });
        return;
      }

      setUnreadAtom({ type: 'PUT', unreadInfo });
    },
    [mx, setUnreadAtom, isMuted, notificationSettings, directRooms]
  );

  // Also the recompute for a preference change: `isMuted` moves whenever the
  // overrides do, so muting a room from anywhere — this device's menu, or an
  // Element mute adopted through the sync — drops its unread here.
  useEffect(() => {
    setUnreadAtom({
      type: 'RESET',
      unreadInfos: getUnreadInfos(),
    });
  }, [mx, setUnreadAtom, isMuted, notificationSettings, directRooms, getUnreadInfos]);

  useEffect(() => getLocalNotifications(mx).subscribeRoom((roomId, unreadInfo) => {
    setUnreadAtom(unreadInfo ? { type: 'PUT', unreadInfo } : { type: 'DELETE', roomId });
  }), [mx, setUnreadAtom]);

  useSyncState(
    mx,
    useCallback(
      (state, prevState) => {
        if (
          (state === SyncState.Prepared && prevState === null) ||
          (state === SyncState.Syncing && prevState !== SyncState.Syncing)
        ) {
          setUnreadAtom({
            type: 'RESET',
            unreadInfos: getUnreadInfos(),
          });
        }
      },
      [setUnreadAtom, getUnreadInfos]
    )
  );

  useEffect(() => {
    const handleTimelineEvent = (
      mEvent: MatrixEvent,
      room: Room | undefined,
      toStartOfTimeline: boolean | undefined,
      removed: boolean,
      data: IRoomTimelineData
    ) => {
      // Cheap checks first: own-sender and event-type filters are O(1), while
      // the policy resolve behind isMuted runs for every event.
      if (!room || !data.liveEvent || room.isSpaceRoom()) return;
      if (mEvent.getSender() === mx.getUserId()) return;
      if (!shouldTrackNotificationEvent(mEvent, mx.getUserId(), true)) return;
      getLocalNotifications(mx).remember(room, mEvent);
      if (isMuted(room.roomId)) {
        getLocalNotifications(mx).remove(room.roomId);
        setUnreadAtom({
          type: 'DELETE',
          roomId: room.roomId,
        });
        return;
      }

      syncRoomUnread(room);
    };
    mx.on(RoomEvent.Timeline, handleTimelineEvent);
    return () => {
      mx.removeListener(RoomEvent.Timeline, handleTimelineEvent);
    };
  }, [mx, setUnreadAtom, syncRoomUnread, isMuted]);

  useEffect(() => {
    const handleChanged = (event: MatrixEvent) => {
      const room = mx.getRoom(event.getRoomId() ?? '');
      if (room) syncRoomUnread(room);
    };
    mx.on(MatrixEventEvent.Decrypted, handleChanged);
    mx.on(MatrixEventEvent.Replaced, handleChanged);
    mx.on(RoomEvent.Redaction, handleChanged);
    return () => {
      mx.removeListener(MatrixEventEvent.Decrypted, handleChanged);
      mx.removeListener(MatrixEventEvent.Replaced, handleChanged);
      mx.removeListener(RoomEvent.Redaction, handleChanged);
    };
  }, [mx, syncRoomUnread]);

  useEffect(() => {
    const handleReceipt = (mEvent: MatrixEvent, room: Room) => {
      const myUserId = mx.getUserId();
      if (!myUserId) return;
      if (room.isSpaceRoom()) return;
      const content = mEvent.getContent<ReceiptContent>();

      const isMyReceipt = Object.keys(content).find((eventId) =>
        (Object.keys(content[eventId]) as ReceiptType[]).find(
          (receiptType) => content[eventId][receiptType][myUserId]
        )
      );
      if (isMyReceipt) {
        syncRoomUnread(room);
      }
    };
    mx.on(RoomEvent.Receipt, handleReceipt);
    return () => {
      mx.removeListener(RoomEvent.Receipt, handleReceipt);
    };
  }, [mx, syncRoomUnread]);

  useEffect(() => {
    const roomListeners = new Map<string, () => void>();

    const bindRoom = (room: Room) => {
      if (roomListeners.has(room.roomId)) return;

      const handleUnreadNotifications = () => {
        syncRoomUnread(room);
      };

      const handleAccountData = (mEvent: MatrixEvent) => {
        if (mEvent.getType() !== EventType.FullyRead) return;
        syncRoomUnread(room);
      };

      room.on(RoomEvent.UnreadNotifications, handleUnreadNotifications);
      // Thread initialization loads through backward pagination, which the live
      // event listener skips. Reconcile once that timeline becomes available.
      room.on(RoomEvent.TimelineReset, handleUnreadNotifications);
      room.on(RoomEvent.AccountData, handleAccountData);
      roomListeners.set(room.roomId, () => {
        room.removeListener(RoomEvent.UnreadNotifications, handleUnreadNotifications);
        room.removeListener(RoomEvent.TimelineReset, handleUnreadNotifications);
        room.removeListener(RoomEvent.AccountData, handleAccountData);
      });
    };

    mx.getRooms().forEach(bindRoom);

    const handleRoom = (room: Room) => {
      bindRoom(room);
    };

    mx.on(ClientEvent.Room, handleRoom);

    return () => {
      mx.removeListener(ClientEvent.Room, handleRoom);
      roomListeners.forEach((unbind) => unbind());
      roomListeners.clear();
    };
  }, [mx, syncRoomUnread]);

  useEffect(() => {
    const handleMembershipChange = (room: Room, membership: string) => {
      if (membership !== Membership.Join) {
        getLocalNotifications(mx).remove(room.roomId);
        setUnreadAtom({
          type: 'DELETE',
          roomId: room.roomId,
        });
      }
    };
    mx.on(RoomEvent.MyMembership, handleMembershipChange);
    return () => {
      mx.removeListener(RoomEvent.MyMembership, handleMembershipChange);
    };
  }, [mx, setUnreadAtom]);

  useStateEventCallback(
    mx,
    useCallback(
      (mEvent) => {
        if (mEvent.getType() === StateEvent.SpaceChild) {
          setUnreadAtom({
            type: 'RESET',
            unreadInfos: getUnreadInfos(),
          });
        }
      },
      [setUnreadAtom, getUnreadInfos]
    )
  );
};
