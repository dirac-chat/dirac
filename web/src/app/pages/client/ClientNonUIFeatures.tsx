import { useAtomValue } from 'jotai';
import React, { useCallback, useEffect, useMemo, useRef } from 'react';
import { avatarNotificationIcon } from '../../utils/media/avatarNotification';
import { roomToUnreadAtom } from '../../state/room/roomToUnread';
import LogoSVG from '../../../../public/res/svg/dirac.svg';
import LogoUnreadSVG from '../../../../public/res/svg/dirac-unread.svg';
import LogoHighlightSVG from '../../../../public/res/svg/dirac-highlight.svg';
import AppIconSVG from '../../../../public/res/svg/dirac-icon.svg';
import NotificationSound from '../../../../public/sound/notification.ogg';
import InviteSound from '../../../../public/sound/invite.ogg';
import { notificationPermission, setFavicon } from '../../utils/dom';
import {
  setUnreadBadge,
  shellNotifications,
  showShellInviteNotification,
  showShellNotification,
} from '../../utils/desktop';
import { useSetting } from '../../state/hooks/settings';
import { settingsAtom } from '../../state/settings';
import { useSwitchAccount } from '../../hooks/useSwitchAccount';
import { useAlive } from '../../hooks/useAlive';
import { allInvitesAtom } from '../../state/room-list/inviteList';

import { useSelectedRoom } from '../../hooks/router/useSelectedRoom';
import { mDirectAtom } from '../../state/mDirectList';
import { accountDeliveryLedger } from '../../notifications/delivery';
import { claimNotification } from '../../notifications/backend';
import { useAccount, useStreamValue } from '../../../backend/hooks';
import { Notification as BackendNotification } from '../../../backend/protocol.gen';
import { useRooms } from '../../hooks/useRooms';
import { useInboxNotificationsSelected } from '../../hooks/router/useInbox';
import { useMediaClient } from '../../hooks/useMediaClient';
import { isSpaceRoom, roomAvatarMxc } from '../../state/rooms';
import { userIdName } from '../../hooks/useMembers';
import { androidNotifications } from '../../utils/androidNotifications';
import { AndroidNotifier } from './AndroidNotifier';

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

function InviteNotifications() {
  const audioRef = useRef<HTMLAudioElement>(null);
  const account = useAccount();
  const invites = useAtomValue(allInvitesAtom);
  const session = useStreamValue('session', {}, account);
  // The invitations that were there when the account came up are not news.
  const live = session?.roomListLoaded === true;
  const knownCountRef = useRef<number>(undefined);

  const switchTo = useSwitchAccount();
  const alive = useAlive();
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
        icon: AppIconSVG,
        badge: LogoSVG,
        body,
        silent: true,
        // One tab's notification replaces another tab's for the same news.
        tag: `dirac-invites:${account}`,
      });

      // A click opens this account's invitations, whichever account is on
      // the screen by then.
      noti.onclick = () => {
        if (!window.closed) {
          window.focus();
          switchTo(account, { kind: 'invites' }).catch(notificationFailed);
        }
        noti.close();
      };
    },
    [switchTo, account]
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
    // The Android app notifies, with its sound, natively.
    if (androidNotifications()) return;
    claimNotification(`invites:${account}:${invites.length}`).then((mine) => {
      // A client that is gone (another account is on the screen) tells nothing.
      if (!mine || !alive()) return;
      if (showNotifications && mayNotify()) notify(count);
      if (notificationSound) playSound();
    });
  }, [account, live, invites, showNotifications, notificationSound, notify, playSound, alive]);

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
  const account = useAccount();
  // Kept on the device: an event told before a reload, or before another
  // account was on the screen, is not told again.
  const deliveryLedger = useMemo(() => accountDeliveryLedger(account), [account]);
  const mediaClient = useMediaClient();
  const rooms = useRooms();
  const latest = useStreamValue('notifications', {}, account);
  const [showNotifications] = useSetting(settingsAtom, 'showNotifications');
  const [notificationSound] = useSetting(settingsAtom, 'isNotificationSounds');
  const directRooms = useAtomValue(mDirectAtom);
  const selectedRoomId = useSelectedRoom();
  const notificationsSelected = useInboxNotificationsSelected();
  const switchTo = useSwitchAccount();
  const alive = useAlive();

  // The effect below runs once per notification; everything else it reads
  // is whatever is current when the notification arrives.
  const stateRef = useRef({
    rooms,
    showNotifications,
    notificationSound,
    directRooms,
    selectedRoomId,
    notificationsSelected,
    switchTo,
  });
  stateRef.current = {
    rooms,
    showNotifications,
    notificationSound,
    directRooms,
    selectedRoomId,
    notificationsSelected,
    switchTo,
  };

  const notify = useCallback(
    (notification: BackendNotification, roomName: string, roomAvatar: string | undefined) => {
      const { roomId, eventId, sender, senderName } = notification;
      if (shellNotifications()) {
        showShellNotification(account, roomId, eventId).catch(notificationFailed);
        return;
      }
      const body = `New inbox notification from ${senderName || userIdName(sender)}`;
      const icon = avatarNotificationIcon(mediaClient, roomAvatar, true);
      const noti = new window.Notification(roomName, {
        icon: icon?.src,
        badge: icon?.src,
        body,
        silent: true,
        // Two tabs that announce the same event to the same account show
        // one notification; two accounts that got it show one each.
        tag: `${account}:${eventId}`,
      });

      noti.onclose = () => icon?.release();
      noti.onerror = () => icon?.release();
      // A click opens this account's list of notifications, whichever
      // account is on the screen by then.
      noti.onclick = () => {
        if (!window.closed) {
          window.focus();
          stateRef.current.switchTo(account, { kind: 'notifications' }).catch(notificationFailed);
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
    // The Android app notifies, with its sound, natively.
    if (androidNotifications()) return;

    // The backend sends only what this device's rules make a notification,
    // and says whether it rings.
    // Of the tabs the app is open in, one deals with the event: the one in
    // front, if there is one. It stays quiet when it already shows the room
    // or the notifications.
    claimNotification(`${account}:${eventId}`).then((mine) => {
      // A client that is gone (another account is on the screen) tells nothing.
      if (!mine || !alive()) return;
      const now = stateRef.current;
      if (document.hasFocus() && (now.selectedRoomId === roomId || now.notificationsSelected)) {
        return;
      }

      if (now.showNotifications && mayNotify() && deliveryLedger.markDesktopDelivered(eventId)) {
        notify(latest, room.name, roomAvatarMxc(room, now.directRooms.has(roomId)));
      }

      if (latest.sound && now.notificationSound && deliveryLedger.markSoundDelivered(eventId)) {
        playSound();
      }
    });
  }, [latest, notify, playSound, account, alive, deliveryLedger]);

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
      <PageZoomFeature />
      <ImageHoverFitFeature />
      <FaviconUpdater />
      <InviteNotifications />
      <MessageNotifications />
      <AndroidNotifier />
    </>
  );
}
