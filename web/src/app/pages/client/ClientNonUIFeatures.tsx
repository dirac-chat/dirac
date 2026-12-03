import { useAtomValue } from 'jotai';
import React, { useCallback, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { avatarNotificationIcon } from '../../utils/media/avatarNotification';
import { roomToUnreadAtom } from '../../state/room/roomToUnread';
import LogoSVG from '../../../../public/res/svg/cinny.svg';
import LogoUnreadSVG from '../../../../public/res/svg/cinny-unread.svg';
import LogoHighlightSVG from '../../../../public/res/svg/cinny-highlight.svg';
import NotificationSound from '../../../../public/sound/notification.ogg';
import InviteSound from '../../../../public/sound/invite.ogg';
import { notificationPermission, setFavicon } from '../../utils/dom';
import {
  onShellNotificationClick,
  setShellNotificationsEnabled,
  setUnreadBadge,
  shellNotifications,
  showShellInviteNotification,
  showShellNotification,
} from '../../utils/desktop';
import { useSetting } from '../../state/hooks/settings';
import { settingsAtom } from '../../state/settings';
import { allInvitesAtom } from '../../state/room-list/inviteList';
import { getInboxInvitesPath, getInboxNotificationsPath } from '../pathUtils';
import { useSelectedRoom } from '../../hooks/router/useSelectedRoom';
import { mDirectAtom } from '../../state/mDirectList';
import { NotificationDeliveryLedger } from '../../notifications/delivery';
import { claimNotification } from '../../notifications/backend';
import { useAccount, useStreamValue } from '../../../backend/hooks';
import { Notification as BackendNotification } from '../../../backend/protocol.gen';
import { useRooms } from '../../hooks/useRooms';
import { useInboxNotificationsSelected } from '../../hooks/router/useInbox';
import { useMediaClient } from '../../hooks/useMediaClient';
import { isSpaceRoom, roomAvatarMxc } from '../../state/rooms';
import { userIdName } from '../../hooks/useMembers';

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
  const rooms = useRooms();
  const roomToUnread = useAtomValue(roomToUnreadAtom);
  // Last applied (hasUnread, ping) pair. roomToUnread changes identity on every
  // count update, but the favicon and OS badge only care about the aggregate,
  // so skip the DOM swap and the Tauri IPC when that aggregate is unchanged.
  const appliedRef = useRef<{ hasUnread: boolean; ping: number }>(undefined);

  useEffect(() => {
    let hasUnread = false;
    let ping = 0;
    roomToUnread.forEach((unread, roomId) => {
      // roomToUnread also aggregates counts onto parent spaces; skip those so a
      // single unread room is not counted once per ancestor space. Any remaining
      // (non-space) entry means a genuinely unread room — including "mentions
      // only" rooms whose notification count is 0 but still hold unread messages.
      if (isSpaceRoom(rooms.get(roomId))) return;
      // A room set to ignore its messages shows them in its own row only.
      if (unread.local) return;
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
      setFavicon(LogoHighlightSVG, 'highlight');
    } else if (hasUnread) {
      setFavicon(LogoUnreadSVG, 'unread');
    } else {
      setFavicon(LogoSVG);
    }

    // Desktop shell: drive the OS taskbar/dock/tray badge with the same state.
    setUnreadBadge(hasUnread, ping);
  }, [rooms, roomToUnread]);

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

/**
 * Whether system notifications may be shown: the browser's permission, or
 * the desktop app showing them itself.
 */
const mayNotify = () => shellNotifications() || notificationPermission('granted');

const notificationFailed = (error: unknown) => {
  // eslint-disable-next-line no-console
  console.error('showing a notification failed:', error);
};

/**
 * The notifications the desktop app shows itself: it learns whether the user
 * wants them, and a click on one opens what a click on the page's own
 * notification opens, for the account the page shows.
 */
function ShellNotifications() {
  const navigate = useNavigate();
  const account = useAccount();
  const [showNotifications] = useSetting(settingsAtom, 'showNotifications');
  useEffect(() => {
    if (!shellNotifications()) return;
    setShellNotificationsEnabled(showNotifications).catch(notificationFailed);
  }, [showNotifications]);
  useEffect(() => {
    if (!shellNotifications()) return undefined;
    return onShellNotificationClick((click) => {
      if (click.account !== account) return;
      navigate(click.opens === 'invites' ? getInboxInvitesPath() : getInboxNotificationsPath());
    });
  }, [navigate, account]);
  return null;
}

function InviteNotifications() {
  const audioRef = useRef<HTMLAudioElement>(null);
  const account = useAccount();
  const invites = useAtomValue(allInvitesAtom);
  const session = useStreamValue('session', {}, account);
  // The invitations that were there when the account came up are not news.
  const live = session?.roomListLoaded === true;
  const knownCountRef = useRef<number>(undefined);

  const navigate = useNavigate();
  const [showNotifications] = useSetting(settingsAtom, 'showNotifications');
  const [notificationSound] = useSetting(settingsAtom, 'isNotificationSounds');

  const notify = useCallback(
    (count: number) => {
      if (shellNotifications()) {
        showShellInviteNotification(account).catch(notificationFailed);
        return;
      }
      const body = `You have ${count} new invitation request.`;
      const noti = new window.Notification('Invitation', {
        icon: LogoSVG,
        badge: LogoSVG,
        body,
        silent: true,
        // One tab's notification replaces another tab's for the same news.
        tag: `dirac-invites:${account}`,
      });

      noti.onclick = () => {
        if (!window.closed) {
          window.focus();
          navigate(getInboxInvitesPath());
        }
        noti.close();
      };
    },
    [navigate, account]
  );

  const playSound = useCallback(() => {
    const audioElement = audioRef.current;
    if (!audioElement) return;
    audioElement.currentTime = 0;
    audioElement.play().catch(() => undefined);
  }, []);

  useEffect(() => {
    if (!live) {
      knownCountRef.current = undefined;
      return;
    }
    const known = knownCountRef.current;
    knownCountRef.current = invites.length;
    if (known === undefined || invites.length <= known) return;

    const count = invites.length - known;
    claimNotification(`invites:${account}:${invites.length}`).then((mine) => {
      if (!mine) return;
      if (showNotifications && mayNotify()) notify(count);
      if (notificationSound) playSound();
    });
  }, [account, live, invites, showNotifications, notificationSound, notify, playSound]);

  return (
    // eslint-disable-next-line jsx-a11y/media-has-caption
    <audio ref={audioRef} style={{ display: 'none' }}>
      <source src={InviteSound} type="audio/ogg" />
    </audio>
  );
}

function MessageNotifications() {
  const audioRef = useRef<HTMLAudioElement>(null);
  const notifRef = useRef<Notification>(undefined);
  const releaseIconRef = useRef<() => void>(undefined);
  useEffect(
    () => () => {
      notifRef.current?.close();
      releaseIconRef.current?.();
    },
    []
  );
  const deliveryLedgerRef = useRef(new NotificationDeliveryLedger());
  const account = useAccount();
  const mediaClient = useMediaClient();
  const rooms = useRooms();
  const latest = useStreamValue('notifications', {}, account);
  const [showNotifications] = useSetting(settingsAtom, 'showNotifications');
  const [notificationSound] = useSetting(settingsAtom, 'isNotificationSounds');
  const directRooms = useAtomValue(mDirectAtom);
  const selectedRoomId = useSelectedRoom();
  const notificationsSelected = useInboxNotificationsSelected();
  const navigate = useNavigate();

  // The effect below runs once per notification; everything else it reads
  // is whatever is current when the notification arrives.
  const stateRef = useRef({
    rooms,
    showNotifications,
    notificationSound,
    directRooms,
    selectedRoomId,
    notificationsSelected,
    navigate,
  });
  stateRef.current = {
    rooms,
    showNotifications,
    notificationSound,
    directRooms,
    selectedRoomId,
    notificationsSelected,
    navigate,
  };

  const notify = useCallback(
    (notification: BackendNotification, roomName: string, roomAvatar: string | undefined) => {
      const { roomId, eventId, sender, senderName } = notification;
      if (shellNotifications()) {
        showShellNotification(account, roomId, eventId).catch(notificationFailed);
        return;
      }
      const body = `New message from ${senderName || userIdName(sender)}`;
      const icon = avatarNotificationIcon(mediaClient, roomAvatar, true);
      const noti = new window.Notification(roomName, {
        icon: icon?.src,
        badge: icon?.src,
        body,
        silent: true,
        // Two tabs that announce the same event show one notification.
        tag: eventId,
      });

      noti.onclose = () => icon?.release();
      noti.onerror = () => icon?.release();
      // A click opens the inbox's list of notifications.
      noti.onclick = () => {
        if (!window.closed) {
          window.focus();
          stateRef.current.navigate(getInboxNotificationsPath());
        }
        noti.close();
        notifRef.current = undefined;
      };

      notifRef.current?.close();
      releaseIconRef.current?.();
      releaseIconRef.current = icon?.release;
      notifRef.current = noti;
    },
    [mediaClient, account]
  );

  const playSound = useCallback(() => {
    const audioElement = audioRef.current;
    if (!audioElement) return;
    audioElement.currentTime = 0;
    audioElement.play().catch(() => undefined);
  }, []);

  useEffect(() => {
    if (!latest) return;
    const { roomId, eventId } = latest;
    const state = stateRef.current;
    const room = state.rooms.get(roomId);
    if (!room || isSpaceRoom(room)) return;

    // The backend sends only what this device's rules make a notification,
    // and says whether it rings.
    // Of the tabs the app is open in, one deals with the event: the one in
    // front, if there is one. It stays quiet when it already shows the room
    // or the notifications.
    claimNotification(eventId).then((mine) => {
      if (!mine) return;
      const now = stateRef.current;
      if (document.hasFocus() && (now.selectedRoomId === roomId || now.notificationsSelected)) {
        return;
      }

      if (
        now.showNotifications &&
        mayNotify() &&
        deliveryLedgerRef.current.markDesktopDelivered(eventId)
      ) {
        notify(latest, room.name, roomAvatarMxc(room, now.directRooms.has(roomId)));
      }

      if (
        latest.sound &&
        now.notificationSound &&
        deliveryLedgerRef.current.markSoundDelivered(eventId)
      ) {
        playSound();
      }
    });
  }, [latest, notify, playSound]);

  return (
    // eslint-disable-next-line jsx-a11y/media-has-caption
    <audio ref={audioRef} style={{ display: 'none' }}>
      <source src={NotificationSound} type="audio/ogg" />
    </audio>
  );
}

/**
 * What the client does besides showing pages: the settings that reach the
 * whole document, the unread mark on the tab and the taskbar, and telling
 * the user about invitations and messages.
 */
export function ClientNonUIFeatures() {
  return (
    <>
      <SystemEmojiFeature />
      <PageZoomFeature />
      <ImageHoverFitFeature />
      <FaviconUpdater />
      <InviteNotifications />
      <MessageNotifications />
      <ShellNotifications />
    </>
  );
}
