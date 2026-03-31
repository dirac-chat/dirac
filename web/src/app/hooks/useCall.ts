import { Room } from 'matrix-js-sdk';
import {
  MatrixRTCSession,
  MatrixRTCSessionEvent,
} from 'matrix-js-sdk/lib/matrixrtc/MatrixRTCSession';
import { CallMembership } from 'matrix-js-sdk/lib/matrixrtc/CallMembership';
import { useEffect, useState } from 'react';
import { MatrixRTCSessionManagerEvents } from 'matrix-js-sdk/lib/matrixrtc/MatrixRTCSessionManager';
import { useMatrixClient } from './useMatrixClient';

type MatrixRTCSessionWithStatic = typeof MatrixRTCSession & {
  sessionMembershipsForRoom?: (
    room: Room,
    sessionDescription: MatrixRTCSession['sessionDescription']
  ) => CallMembership[];
};

type SessionDescriptionWithMemberships = MatrixRTCSession['sessionDescription'] & {
  memberships?: (CallMembership & { room_id?: string })[];
};

export const getCallMembershipsForRoom = (
  room: Room,
  sessionDescription: MatrixRTCSession['sessionDescription']
): CallMembership[] => {
  const { sessionMembershipsForRoom } = MatrixRTCSession as MatrixRTCSessionWithStatic;
  if (typeof sessionMembershipsForRoom === 'function') {
    return sessionMembershipsForRoom(room, sessionDescription);
  }

  if (!sessionDescription) return [];

  const { memberships } = sessionDescription as SessionDescriptionWithMemberships;
  if (!Array.isArray(memberships)) return [];

  return memberships.filter((membership) => {
    const membershipRoomId = membership.room_id;
    return membershipRoomId ? membershipRoomId === room.roomId : true;
  });
};

export const useCallSession = (room: Room): MatrixRTCSession => {
  const mx = useMatrixClient();

  const [session, setSession] = useState(mx.matrixRTC.getRoomSession(room));

  useEffect(() => {
    const start = (roomId: string) => {
      if (roomId !== room.roomId) return;
      setSession(mx.matrixRTC.getRoomSession(room));
    };
    const end = (roomId: string) => {
      if (roomId !== room.roomId) return;
      setSession(mx.matrixRTC.getRoomSession(room));
    };
    mx.matrixRTC.on(MatrixRTCSessionManagerEvents.SessionStarted, start);
    mx.matrixRTC.on(MatrixRTCSessionManagerEvents.SessionEnded, end);
    return () => {
      mx.matrixRTC.off(MatrixRTCSessionManagerEvents.SessionStarted, start);
      mx.matrixRTC.off(MatrixRTCSessionManagerEvents.SessionEnded, end);
    };
  }, [mx, room]);

  return session;
};

export const useCallMembers = (room: Room, session: MatrixRTCSession): CallMembership[] => {
  const [memberships, setMemberships] = useState<CallMembership[]>(() =>
    getCallMembershipsForRoom(room, session.sessionDescription)
  );

  useEffect(() => {
    const updateMemberships = () => {
      setMemberships(getCallMembershipsForRoom(room, session.sessionDescription));
    };

    updateMemberships();

    session.on(MatrixRTCSessionEvent.MembershipsChanged, updateMemberships);
    return () => {
      session.removeListener(MatrixRTCSessionEvent.MembershipsChanged, updateMemberships);
    };
  }, [room, session]);

  return memberships;
};

export const useCallMembersChange = (session: MatrixRTCSession, callback: () => void): void => {
  useEffect(() => {
    session.on(MatrixRTCSessionEvent.MembershipsChanged, callback);
    return () => {
      session.removeListener(MatrixRTCSessionEvent.MembershipsChanged, callback);
    };
  }, [session, callback]);
};
