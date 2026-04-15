import { Room } from 'matrix-js-sdk';
import {
  MatrixRTCSession,
  MatrixRTCSessionEvent,
} from 'matrix-js-sdk/lib/matrixrtc/MatrixRTCSession';
import { CallMembership } from 'matrix-js-sdk/lib/matrixrtc/CallMembership';
import { useEffect, useState } from 'react';
import { MatrixRTCSessionManagerEvents } from 'matrix-js-sdk/lib/matrixrtc/MatrixRTCSessionManager';
import { useMatrixClient } from './useMatrixClient';

type MatrixRTCSessionWithMemberships = MatrixRTCSession & {
  memberships?: CallMembership[];
  sessionDescription?: {
    memberships?: (CallMembership & { room_id?: string })[];
  };
};

export const getCallMembershipsForRoom = (
  room: Room,
  session: MatrixRTCSession
): CallMembership[] => {
  const rtcSession = session as MatrixRTCSessionWithMemberships;

  // Newer matrix-js-sdk versions keep the resolved live memberships directly on the session.
  if (Array.isArray(rtcSession.memberships)) {
    return rtcSession.memberships;
  }

  // Fallback for older session shapes that still expose a legacy session description payload.
  const memberships = rtcSession.sessionDescription?.memberships;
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
    getCallMembershipsForRoom(room, session)
  );

  useEffect(() => {
    const updateMemberships = () => {
      setMemberships(getCallMembershipsForRoom(room, session));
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
