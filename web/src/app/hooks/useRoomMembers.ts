import { MatrixClient, MatrixEvent, Room, RoomMember, RoomMemberEvent } from 'matrix-js-sdk';
import { useEffect, useState } from 'react';

export const useRoomMembers = (mx: MatrixClient, roomId: string): RoomMember[] => {
  const [members, setMembers] = useState<RoomMember[]>([]);

  useEffect(() => {
    const room = mx.getRoom(roomId);
    let loadingMembers = true;
    let disposed = false;

    const updateMemberList = (event?: MatrixEvent) => {
      if (!room || disposed || (event && event.getRoomId() !== roomId)) return;
      if (loadingMembers) return;
      setMembers(room.getMembers());
    };

    if (room) {
      setMembers(room.getMembers());
      room.loadMembersIfNeeded().then(() => {
        loadingMembers = false;
        if (disposed) return;
        updateMemberList();
      });
    }

    mx.on(RoomMemberEvent.Membership, updateMemberList);
    mx.on(RoomMemberEvent.PowerLevel, updateMemberList);
    return () => {
      disposed = true;
      mx.removeListener(RoomMemberEvent.Membership, updateMemberList);
      mx.removeListener(RoomMemberEvent.PowerLevel, updateMemberList);
    };
  }, [mx, roomId]);

  return members;
};

/**
 * Ensures the lazy-loaded member list for `room` is fetched while the room is
 * open, without subscribing to membership/power-level churn. Consumers
 * re-render exactly once, when the out-of-band members land, so typing /
 * receipt / reaction / reply authors resolve to real names and avatars.
 * Returns whether the members for the current `room` have finished loading.
 */
export const useLoadRoomMembers = (room: Room): boolean => {
  const [loadedRoom, setLoadedRoom] = useState<Room | undefined>(undefined);

  useEffect(() => {
    let disposed = false;
    room
      .loadMembersIfNeeded()
      .then(() => {
        if (!disposed) setLoadedRoom(room);
      })
      .catch(() => {
        // Members stay lazy; the SDK resets its cached promise on failure so a
        // later mount (or the members drawer) can retry.
      });
    return () => {
      disposed = true;
    };
  }, [room]);

  return loadedRoom === room;
};
