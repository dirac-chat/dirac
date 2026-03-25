import { useAtomValue } from 'jotai';
import React, { ReactNode, useCallback, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { ClientEvent, MatrixEventEvent, Room, RoomEvent, RoomEventHandlerMap } from 'matrix-js-sdk';
import { roomToUnreadAtom, unreadEqual, unreadInfoToUnread } from '../../state/room/roomToUnread';
import LogoSVG from '../../../../public/res/svg/cinny.svg';
import LogoUnreadSVG from '../../../../public/res/svg/cinny-unread.svg';
import LogoHighlightSVG from '../../../../public/res/svg/cinny-highlight.svg';
import NotificationSound from '../../../../public/sound/notification.ogg';
import InviteSound from '../../../../public/sound/invite.ogg';
import { notificationPermission, setFavicon } from '../../utils/dom';
import { useSetting } from '../../state/hooks/settings';
import { settingsAtom } from '../../state/settings';
import { allInvitesAtom } from '../../state/room-list/inviteList';
import { usePreviousValue } from '../../hooks/usePreviousValue';
import { useMatrixClient } from '../../hooks/useMatrixClient';
import { getInboxInvitesPath, getInboxNotificationsPath } from '../pathUtils';
import {
  getMemberDisplayName,
  getNotificationType,
  getUnreadInfo,
  isNotificationEvent,
} from '../../utils/room';
import { NotificationType, UnreadInfo } from '../../../types/matrix/room';
import { getMxIdLocalPart, mxcUrlToHttp } from '../../utils/matrix';
import { useSelectedRoom } from '../../hooks/router/useSelectedRoom';
import { useInboxNotificationsSelected } from '../../hooks/router/useInbox';
import { useMediaAuthentication } from '../../hooks/useMediaAuthentication';
import { EncryptedRoomIndexer } from '../../features/message-index/EncryptedRoomIndexer';

function SystemEmojiFeature() {
  const [twitterEmoji] = useSetting(settingsAtom, 'twitterEmoji');

  if (twitterEmoji) {
    document.documentElement.style.setProperty('--font-emoji', 'Twemoji');
  } else {
    document.documentElement.style.setProperty('--font-emoji', 'Twemoji_DISABLED');
  }

  return null;
}

function PageZoomFeature() {
  const [pageZoom] = useSetting(settingsAtom, 'pageZoom');

  if (pageZoom === 100) {
    document.documentElement.style.removeProperty('font-size');
  } else {
    document.documentElement.style.setProperty('font-size', `calc(1em * ${pageZoom / 100})`);
  }

  return null;
}

function ImageHoverFitFeature() {
  const [shrinkTimelineImages] = useSetting(settingsAtom, 'shrinkTimelineImages');
  const [hoverSwapTimelineImageFit] = useSetting(settingsAtom, 'hoverSwapTimelineImageFit');

  useEffect(() => {
    document.body.dataset.timelineImageFit = shrinkTimelineImages ? 'contain' : 'cover';
    document.body.dataset.timelineImageHover = hoverSwapTimelineImageFit ? 'true' : 'false';

    return () => {
      delete document.body.dataset.timelineImageFit;
      delete document.body.dataset.timelineImageHover;
    };
  }, [shrinkTimelineImages, hoverSwapTimelineImageFit]);

  return null;
}

function FaviconUpdater() {
  const roomToUnread = useAtomValue(roomToUnreadAtom);

  useEffect(() => {
    let notification = false;
    let highlight = false;
    roomToUnread.forEach((unread) => {
      if (unread.total > 0) {
        notification = true;
      }
      if (unread.highlight > 0) {
        highlight = true;
      }
    });

    if (notification) {
      setFavicon(highlight ? LogoHighlightSVG : LogoUnreadSVG);
    } else {
      setFavicon(LogoSVG);
    }
  }, [roomToUnread]);

  return null;
}

function InviteNotifications() {
  const audioRef = useRef<HTMLAudioElement>(null);
  const invites = useAtomValue(allInvitesAtom);
  const perviousInviteLen = usePreviousValue(invites.length, 0);
  const mx = useMatrixClient();

  const navigate = useNavigate();
  const [showNotifications] = useSetting(settingsAtom, 'showNotifications');
  const [notificationSound] = useSetting(settingsAtom, 'isNotificationSounds');

  const notify = useCallback(
    (count: number) => {
      const noti = new window.Notification('Invitation', {
        icon: LogoSVG,
        badge: LogoSVG,
        body: `You have ${count} new invitation request.`,
        silent: true,
      });

      noti.onclick = () => {
        if (!window.closed) navigate(getInboxInvitesPath());
        noti.close();
      };
    },
    [navigate]
  );

  const playSound = useCallback(() => {
    const audioElement = audioRef.current;
    if (!audioElement) return;
    audioElement.currentTime = 0;
    audioElement.play().catch(() => undefined);
  }, []);

  useEffect(() => {
    if (invites.length > perviousInviteLen && mx.getSyncState() === 'SYNCING') {
      if (showNotifications && notificationPermission('granted')) {
        notify(invites.length - perviousInviteLen);
      }

      if (notificationSound) {
        playSound();
      }
    }
  }, [mx, invites, perviousInviteLen, showNotifications, notificationSound, notify, playSound]);

  return (
    // eslint-disable-next-line jsx-a11y/media-has-caption
    <audio ref={audioRef} style={{ display: 'none' }}>
      <source src={InviteSound} type="audio/ogg" />
    </audio>
  );
}

function MessageNotifications() {
  const audioRef = useRef<HTMLAudioElement>(null);
  const notifRef = useRef<Notification>();
  const unreadCacheRef = useRef<Map<string, UnreadInfo>>(new Map());
  const latestEventRef = useRef<Map<string, { eventId: string; sender: string }>>(new Map());
  const playedSoundRef = useRef<Map<string, number>>(new Map());
  const mx = useMatrixClient();
  const useAuthentication = useMediaAuthentication();
  const [showNotifications] = useSetting(settingsAtom, 'showNotifications');
  const [notificationSound] = useSetting(settingsAtom, 'isNotificationSounds');

  const navigate = useNavigate();
  const notificationSelected = useInboxNotificationsSelected();
  const selectedRoomId = useSelectedRoom();

  const notify = useCallback(
    ({
      roomName,
      roomAvatar,
      username,
    }: {
      roomName: string;
      roomAvatar?: string;
      username: string;
      roomId: string;
      eventId: string;
    }) => {
      const noti = new window.Notification(roomName, {
        icon: roomAvatar,
        badge: roomAvatar,
        body: `New inbox notification from ${username}`,
        silent: true,
      });

      noti.onclick = () => {
        if (!window.closed) navigate(getInboxNotificationsPath());
        noti.close();
        notifRef.current = undefined;
      };

      notifRef.current?.close();
      notifRef.current = noti;
    },
    [navigate]
  );

  const playSound = useCallback(() => {
    const audioElement = audioRef.current;
    if (!audioElement) return;
    audioElement.currentTime = 0;
    audioElement.play().catch(() => undefined);
  }, []);

  const playSoundForEvent = useCallback(
    (eventId?: string) => {
      if (!eventId) {
        playSound();
        return;
      }

      const now = Date.now();
      const playedSound = playedSoundRef.current;

      playedSound.forEach((timestamp, playedEventId) => {
        if (now - timestamp > 30_000) {
          playedSound.delete(playedEventId);
        }
      });

      const lastPlayedAt = playedSound.get(eventId);
      if (lastPlayedAt && now - lastPlayedAt < 5_000) {
        return;
      }

      playedSound.set(eventId, now);
      playSound();
    },
    [playSound]
  );

  useEffect(() => {
    const getLatestEventMeta = (room: Room): { eventId: string; sender: string } | undefined => {
      const pendingMeta = latestEventRef.current.get(room.roomId);
      if (pendingMeta) return pendingMeta;

      const events = room.getLiveTimeline().getEvents();
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const event = events[i];
        if (event && isNotificationEvent(event)) {
          const sender = event.getSender();
          const eventId = event.getId();
          if (sender && eventId && sender !== mx.getUserId()) {
            return { sender, eventId };
          }
        }
      }

      return undefined;
    };

    const handleUnreadChange = (room: Room) => {
      const isWindowFocused = document.hasFocus();
      const isFocusedInRoom =
        isWindowFocused && (selectedRoomId === room.roomId || notificationSelected);
      if (isFocusedInRoom) return;

      const unreadInfo = getUnreadInfo(room);
      const cachedUnreadInfo = unreadCacheRef.current.get(room.roomId);
      unreadCacheRef.current.set(room.roomId, unreadInfo);

      if (unreadInfo.total === 0) return;
      if (
        cachedUnreadInfo &&
        unreadEqual(unreadInfoToUnread(cachedUnreadInfo), unreadInfoToUnread(unreadInfo))
      ) {
        return;
      }

      const latestEvent = getLatestEventMeta(room);
      if (!latestEvent) return;

      if (showNotifications && notificationPermission('granted')) {
        const avatarMxc =
          room.getAvatarFallbackMember()?.getMxcAvatarUrl() ?? room.getMxcAvatarUrl();
        notify({
          roomName: room.name ?? 'Unknown',
          roomAvatar: avatarMxc
            ? mxcUrlToHttp(mx, avatarMxc, useAuthentication, 96, 96, 'crop') ?? undefined
            : undefined,
          username:
            getMemberDisplayName(room, latestEvent.sender) ??
            getMxIdLocalPart(latestEvent.sender) ??
            latestEvent.sender,
          roomId: room.roomId,
          eventId: latestEvent.eventId,
        });
      }

      if (notificationSound) {
        playSoundForEvent(latestEvent.eventId);
      }
    };

    const handleTimelineEvent: RoomEventHandlerMap[RoomEvent.Timeline] = (
      mEvent,
      room,
      toStartOfTimeline,
      removed,
      data
    ) => {
      if (mx.getSyncState() !== 'SYNCING') return;
      if (
        !room ||
        !data.liveEvent ||
        room.isSpaceRoom() ||
        !isNotificationEvent(mEvent) ||
        getNotificationType(mx, room.roomId) === NotificationType.Mute
      ) {
        return;
      }

      const sender = mEvent.getSender();
      const eventId = mEvent.getId();
      if (!sender || !eventId || mEvent.getSender() === mx.getUserId()) return;
      latestEventRef.current.set(room.roomId, { sender, eventId });

      const myUserId = mx.getUserId();

      // Check mentions in content (works for unencrypted messages)
      const checkMention = (content: Record<string, any>): boolean => {
        if (!myUserId) return false;
        return !!(
          content?.['m.mentions']?.user_ids?.includes(myUserId) ||
          content?.body?.includes(myUserId) ||
          content?.formatted_body?.includes(myUserId)
        );
      };

      const isWindowFocused = document.hasFocus();
      const isFocusedInRoom = isWindowFocused && (selectedRoomId === room?.roomId || notificationSelected);

      // For mentions: play sound if window is not focused
      // For encrypted messages, content may not be available yet
      if (mEvent.isEncrypted() && !mEvent.isDecryptionFailure()) {
        const handleDecrypted = () => {
          mEvent.removeListener(MatrixEventEvent.Decrypted, handleDecrypted);
          const decryptedContent = mEvent.getContent();
          if (checkMention(decryptedContent) && !document.hasFocus()) {
            playSoundForEvent(eventId);
          }
        };
        const currentContent = mEvent.getContent();
        if (currentContent?.body) {
          if (checkMention(currentContent) && !isWindowFocused) {
            playSoundForEvent(eventId);
          }
        } else {
          mEvent.on(MatrixEventEvent.Decrypted, handleDecrypted);
        }
      } else {
        const content = mEvent.getContent();
        if (checkMention(content) && !isWindowFocused) {
          playSoundForEvent(eventId);
        }
      }

      // Skip desktop notification + regular sound if focused in the room
      if (isFocusedInRoom) return;

      handleUnreadChange(room);
    };

    const roomListeners = new Map<string, () => void>();

    const bindRoom = (room: Room) => {
      if (roomListeners.has(room.roomId)) return;

      const handleUnreadNotifications = (_unread?: unknown, threadId?: string) => {
        if (threadId) return;
        if (mx.getSyncState() !== 'SYNCING') return;
        if (room.isSpaceRoom()) return;
        if (getNotificationType(mx, room.roomId) === NotificationType.Mute) return;

        handleUnreadChange(room);
      };

      room.on(RoomEvent.UnreadNotifications, handleUnreadNotifications);
      roomListeners.set(room.roomId, () => {
        room.removeListener(RoomEvent.UnreadNotifications, handleUnreadNotifications);
      });
    };

    mx.getRooms().forEach(bindRoom);

    const handleRoom = (room: Room) => {
      bindRoom(room);
    };

    mx.on(RoomEvent.Timeline, handleTimelineEvent);
    mx.on(ClientEvent.Room, handleRoom);
    return () => {
      mx.removeListener(RoomEvent.Timeline, handleTimelineEvent);
      mx.removeListener(ClientEvent.Room, handleRoom);
      roomListeners.forEach((unbind) => unbind());
      roomListeners.clear();
    };
  }, [
    mx,
    notificationSound,
    notificationSelected,
    showNotifications,
    playSoundForEvent,
    notify,
    selectedRoomId,
    useAuthentication,
  ]);

  return (
    // eslint-disable-next-line jsx-a11y/media-has-caption
    <audio ref={audioRef} style={{ display: 'none' }}>
      <source src={NotificationSound} type="audio/ogg" />
    </audio>
  );
}

type ClientNonUIFeaturesProps = {
  children: ReactNode;
};

export function ClientNonUIFeatures({ children }: ClientNonUIFeaturesProps) {
  return (
    <>
      <SystemEmojiFeature />
      <PageZoomFeature />
      <ImageHoverFitFeature />
      <FaviconUpdater />
      <InviteNotifications />
      <MessageNotifications />
      <EncryptedRoomIndexer />
      {children}
    </>
  );
}
