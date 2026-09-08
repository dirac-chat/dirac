import { useAtomValue } from 'jotai';
import React, { ReactNode, useCallback, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { MatrixEventEvent, Room, RoomEvent, RoomEventHandlerMap } from 'matrix-js-sdk';
import { roomToUnreadAtom } from '../../state/room/roomToUnread';
import LogoSVG from '../../../../public/res/svg/cinny.svg';
import LogoUnreadSVG from '../../../../public/res/svg/cinny-unread.svg';
import LogoHighlightSVG from '../../../../public/res/svg/cinny-highlight.svg';
import NotificationSound from '../../../../public/sound/notification.ogg';
import InviteSound from '../../../../public/sound/invite.ogg';
import { notificationPermission, setFavicon } from '../../utils/dom';
import { setUnreadBadge } from '../../utils/desktop';
import { useSetting } from '../../state/hooks/settings';
import { settingsAtom } from '../../state/settings';
import { allInvitesAtom } from '../../state/room-list/inviteList';
import { usePreviousValue } from '../../hooks/usePreviousValue';
import { useMatrixClient } from '../../hooks/useMatrixClient';
import { getInboxInvitesPath, getInboxNotificationsPath } from '../pathUtils';
import { getMemberDisplayName } from '../../utils/room';
import { getMxIdLocalPart, mxcUrlToHttp } from '../../utils/matrix';
import { useSelectedRoom } from '../../hooks/router/useSelectedRoom';
import { useInboxNotificationsSelected } from '../../hooks/router/useInbox';
import { useMediaAuthentication } from '../../hooks/useMediaAuthentication';
import { EncryptedRoomIndexer } from '../../features/message-index/EncryptedRoomIndexer';
import { PerfProbe } from '../../perf/PerfProbe';
import { mDirectAtom } from '../../state/mDirectList';
import { resolveNotificationTarget, useNotificationSettings } from '../../hooks/useNotificationSettings';
import { classifyNotificationEvent } from '../../notifications/classifier';
import { NotificationDeliveryLedger } from '../../notifications/delivery';
import { getNotificationTraits, isNotificationEdit, shouldTrackNotificationEvent } from '../../notifications/matrix';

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
  const mx = useMatrixClient();
  const roomToUnread = useAtomValue(roomToUnreadAtom);
  // Last applied (hasUnread, ping) pair. roomToUnread changes identity on every
  // count update, but the favicon and OS badge only care about the aggregate,
  // so skip the DOM swap and the Tauri IPC when that aggregate is unchanged.
  const appliedRef = useRef<{ hasUnread: boolean; ping: number }>();

  useEffect(() => {
    let hasUnread = false;
    let ping = 0;
    roomToUnread.forEach((unread, roomId) => {
      // roomToUnread also aggregates counts onto parent spaces; skip those so a
      // single unread room is not counted once per ancestor space. Any remaining
      // (non-space) entry means a genuinely unread room — including "mentions
      // only" rooms whose notification count is 0 but still hold unread messages.
      if (mx.getRoom(roomId)?.isSpaceRoom()) return;
      hasUnread = true;
      ping += unread.highlight;
    });

    const applied = appliedRef.current;
    if (applied && applied.hasUnread === hasUnread && applied.ping === ping) return;
    appliedRef.current = { hasUnread, ping };

    // Favicon (browser tab / PWA): red dot for pings, neutral dot for any other
    // unread, plain logo when caught up. Muted rooms are already excluded from
    // roomToUnread, so this follows the user's notification settings.
    if (ping > 0) {
      setFavicon(LogoHighlightSVG);
    } else if (hasUnread) {
      setFavicon(LogoUnreadSVG);
    } else {
      setFavicon(LogoSVG);
    }

    // Desktop shell: drive the OS taskbar/dock/tray badge with the same state.
    setUnreadBadge(hasUnread, ping);
  }, [mx, roomToUnread]);

  // Clear both indicators on unmount (logout / client swap) so a stale dot does
  // not linger on the tab or the taskbar.
  useEffect(
    () => () => {
      appliedRef.current = undefined;
      setFavicon(LogoSVG);
      setUnreadBadge(false, 0);
    },
    []
  );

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
  const deliveryLedgerRef = useRef(new NotificationDeliveryLedger());
  const mx = useMatrixClient();
  const useAuthentication = useMediaAuthentication();
  const [showNotifications] = useSetting(settingsAtom, 'showNotifications');
  const [notificationSound] = useSetting(settingsAtom, 'isNotificationSounds');
  const notificationSettings = useNotificationSettings();
  const directRooms = useAtomValue(mDirectAtom);
  const notificationSettingsRef = useRef(notificationSettings);
  const directRoomsRef = useRef(directRooms);
  const showNotificationsRef = useRef(showNotifications);
  const notificationSoundRef = useRef(notificationSound);

  const navigate = useNavigate();
  const notificationSelected = useInboxNotificationsSelected();
  const selectedRoomId = useSelectedRoom();
  const notificationSelectedRef = useRef(notificationSelected);
  const selectedRoomIdRef = useRef(selectedRoomId);

  notificationSettingsRef.current = notificationSettings;
  directRoomsRef.current = directRooms;
  showNotificationsRef.current = showNotifications;
  notificationSoundRef.current = notificationSound;
  notificationSelectedRef.current = notificationSelected;
  selectedRoomIdRef.current = selectedRoomId;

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

  useEffect(() => {
    const myUserId = mx.getUserId();
    const username = getMxIdLocalPart(myUserId ?? '') ?? undefined;
    const displayName = myUserId ? mx.getUser(myUserId)?.displayName ?? undefined : undefined;

    const deliverForEvent = (event: Parameters<RoomEventHandlerMap[typeof RoomEvent.Timeline]>[0], room: Room) => {
      if (!shouldTrackNotificationEvent(event, myUserId)) return;
      const eventId = event.getId();
      const sender = event.getSender();
      if (!eventId || !sender) return;

      const isWindowFocused = document.hasFocus();
      const isFocusedInRoom =
        isWindowFocused &&
        (selectedRoomIdRef.current === room.roomId || notificationSelectedRef.current);
      if (isFocusedInRoom) return;

      const content = event.getContent<Record<string, unknown>>();
      const outcome = classifyNotificationEvent(
        notificationSettingsRef.current,
        room.roomId,
        resolveNotificationTarget(room, directRoomsRef.current),
        getNotificationTraits({
          content,
          myUserId,
          displayName,
          username,
          keywords: notificationSettingsRef.current.keywords,
          isRegularMessage: true,
          isEdit: isNotificationEdit(event),
        })
      );

      const avatarMxc =
        room.getAvatarFallbackMember()?.getMxcAvatarUrl() ?? room.getMxcAvatarUrl();
      const roomAvatar = avatarMxc
        ? mxcUrlToHttp(mx, avatarMxc, useAuthentication, 96, 96, 'crop') ?? undefined
        : undefined;

      if (
        outcome.desktopNotification &&
        showNotificationsRef.current &&
        notificationPermission('granted') &&
        deliveryLedgerRef.current.markDesktopDelivered(eventId)
      ) {
        notify({
          roomName: room.name ?? 'Unknown',
          roomAvatar,
          username:
            getMemberDisplayName(room, sender) ??
            getMxIdLocalPart(sender) ??
            sender,
          roomId: room.roomId,
          eventId,
        });
      }

      if (
        outcome.sound &&
        notificationSoundRef.current &&
        deliveryLedgerRef.current.markSoundDelivered(eventId)
      ) {
        playSound();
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
        !shouldTrackNotificationEvent(mEvent, myUserId)
      ) {
        return;
      }

      if (mEvent.isEncrypted() && !mEvent.isDecryptionFailure()) {
        const handleDecrypted = () => {
          mEvent.removeListener(MatrixEventEvent.Decrypted, handleDecrypted);
          deliverForEvent(mEvent, room);
        };
        const currentContent = mEvent.getContent<Record<string, unknown>>();
        if (currentContent?.body || currentContent?.['m.mentions']) {
          deliverForEvent(mEvent, room);
        } else {
          mEvent.on(MatrixEventEvent.Decrypted, handleDecrypted);
        }
      } else {
        deliverForEvent(mEvent, room);
      }
    };

    mx.on(RoomEvent.Timeline, handleTimelineEvent);
    return () => {
      mx.removeListener(RoomEvent.Timeline, handleTimelineEvent);
    };
  }, [
    mx,
    notify,
    playSound,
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
      <PerfProbe />
      {children}
    </>
  );
}
