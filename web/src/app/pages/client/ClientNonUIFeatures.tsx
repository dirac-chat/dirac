import { notifier, notifiesHere, notifiesNatively } from '../../host/ways';
import { useAtomValue } from 'jotai';
import React, { useCallback, useEffect, useMemo, useRef } from 'react';
import { useMatches } from 'react-router-dom';
import { notificationPicture } from '../../utils/media/avatarNotification';
import { roomToUnreadAtom } from '../../state/room/roomToUnread';
import LogoSVG from '../../../../public/res/svg/dirac.svg';
import LogoUnreadSVG from '../../../../public/res/svg/dirac-unread.svg';
import LogoHighlightSVG from '../../../../public/res/svg/dirac-highlight.svg';
import AppIconSVG from '../../../../public/res/svg/dirac-icon.svg';
import NotificationSound from '../../../../public/sound/notification.ogg';
import InviteSound from '../../../../public/sound/invite.ogg';
import { notificationPermission, setFavicon } from '../../utils/dom';
import {
  setShellNotificationPicture,
  setUnreadBadge,
  showShellInviteNotification,
  showShellNotification,
  showShellSignInNotification,
} from '../../utils/desktop';
import { useSetting } from '../../state/preferences';
import { useIgnoredUsers } from '../../hooks/useIgnoredUsers';
import { useNotifiesHere } from '../../state/hooks/notifiesHere';
import { useSwitchAccount } from '../../hooks/useSwitchAccount';
import { notifiedPlace } from '../../state/notificationTap';
import { useOpenVerification } from '../../hooks/useOpenVerification';
import { signInNotice, signInRequest } from '../../state/verificationRequest';
import { deviceVerification } from '../../features/recovery/recoveryNeed';
import { useAlive } from '../../hooks/useAlive';
import { useRefuseStrayFiles } from '../../hooks/useFileDrop';
import { accountDeliveryLedger } from '../../notifications/delivery';
import { claimNotification } from '../../notifications/backend';
import { isSealed, notificationBody } from '../../notifications/body';
import {
  AccountProvider,
  useAccount,
  useCommand,
  useReplica,
  useShownSessionVerification,
  useSignIn,
  useStreamItems,
  useStreamStatus,
  useStreamValue,
} from '../../../backend/hooks';
import {
  AccountSummary,
  Notification as BackendNotification,
  Verification,
} from '../../../backend/protocol.gen';
import { useRoomIdForAlias, useRooms } from '../../hooks/useRooms';
import { useInboxNotificationsSelected } from '../../hooks/router/useInbox';
import { makeMediaClient } from '../../utils/media/mediaClient';
import { showableAccount } from '../../state/backend';
import { isRoomAlias } from '../../utils/matrix';
import { isSpaceRoom, roomAvatarMxc } from '../../state/rooms';
import { NativeNotifier } from './NativeNotifier';

function PageZoomFeature() {
  const [pageZoom] = useSetting('zoom');

  if (pageZoom === 100) {
    document.documentElement.style.removeProperty('font-size');
  } else {
    document.documentElement.style.setProperty('font-size', `calc(1em * ${pageZoom / 100})`);
  }

  return null;
}

function ImageHoverFitFeature() {
  const [shrinkTimelineImages] = useSetting('pictureShrink');
  const [hoverSwapTimelineImageFit] = useSetting('pictureHoverFit');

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
const mayNotify = () => notifier() === 'app' || notificationPermission('granted');

const notificationFailed = (error: unknown) => {
  // eslint-disable-next-line no-console
  console.error('showing a notification failed:', error);
};

/**
 * The rooms each sign-in is known to be invited to, from its first list on,
 * and when it saw an invitation go. Kept while its list is interrupted or the
 * client is drawn anew, as when the window grows past a phone's width: what
 * comes meanwhile is news.
 */
const knownInvites = new Map<string, { rooms: Set<string>; gone: Map<string, number> }>();

/** Invitations that come together are told of together. */
const INVITES_TOGETHER_MS = 50;

function InviteNotifications() {
  const audioRef = useRef<HTMLAudioElement>(null);
  const account = useAccount();
  const signIn = useSignIn();
  const replica = useReplica();
  const invited = useStreamItems('rooms', {}, account)
    .filter((room) => room.membership === 'invited')
    .map((room) => room.roomId)
    .sort()
    .join('\n');
  const session = useStreamValue('session', {}, account);
  // The invitations that were there when the account came up are not news.
  const roomsStatus = useStreamStatus('rooms', {}, account);
  const live = session?.roomListLoaded === true && roomsStatus === 'ready';

  const switchTo = useSwitchAccount();
  const alive = useAlive();
  const { show: showNotifications, sound: notificationSound } = useNotifiesHere(account);

  const notify = useCallback(
    (newInvites: number) => {
      if (notifier() === 'app') {
        showShellInviteNotification(account).catch(notificationFailed);
        return;
      }
      const body = `You have ${newInvites} new invitation request.`;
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
          switchTo(account, { kind: 'invites' }, { notified: true }).catch(notificationFailed);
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

  const togetherRef = useRef(0);
  const tell = useCallback(() => {
    togetherRef.current += 1;
    if (togetherRef.current > 1) return;
    setTimeout(() => {
      const count = togetherRef.current;
      togetherRef.current = 0;
      if (!alive()) return;
      if (showNotifications && mayNotify()) notify(count);
      if (notificationSound) playSound();
    }, INVITES_TOGETHER_MS);
  }, [alive, showNotifications, notificationSound, notify, playSound]);

  // The invitations of the last list, while it is not interrupted.
  const listedRef = useRef<ReadonlySet<string>>(undefined);
  useEffect(() => {
    if (!live) {
      listedRef.current = undefined;
      return;
    }
    const listed = new Set(invited ? invited.split('\n') : []);
    const before = listedRef.current;
    listedRef.current = listed;
    const key = `${account}\n${signIn ?? ''}`;
    const known = knownInvites.get(key);
    if (!known) {
      knownInvites.set(key, { rooms: new Set(listed), gone: new Map() });
      return;
    }
    // A list that starts again, as after Clear Cache, comes in parts: a room
    // it does not have yet is no invitation that went.
    const rooms = replica.store('rooms', {}, account, signIn);
    known.rooms.forEach((roomId) => {
      if (listed.has(roomId) || !(before?.has(roomId) || rooms.has(roomId))) return;
      known.rooms.delete(roomId);
      known.gone.set(roomId, Date.now());
    });
    listed.forEach((roomId) => {
      if (known.rooms.has(roomId)) return;
      known.rooms.add(roomId);
      // Each by itself: another tab may hear of several at once, or late.
      claimNotification(`invites:${account}:${roomId}`, (already, confirm) => {
        if (!alive()) return;
        // Told of, unless it went and came again since.
        if ((already.desktopDeliveredAt ?? 0) > (known.gone.get(roomId) ?? 0)) return true;
        tell();
        confirm('desktopDeliveredAt', Date.now());
        return true;
      }).catch(notificationFailed);
    });
  }, [account, signIn, replica, live, invited, tell, alive]);

  return (
    // eslint-disable-next-line jsx-a11y/media-has-caption
    <audio ref={audioRef} style={{ display: 'none' }}>
      <source src={InviteSound} type="audio/ogg" />
    </audio>
  );
}

/** The notification the page shows, or is about to show, for a message. */
type Told = {
  roomId: string;
  eventId: string;
  /** The message as the backend told it last. */
  said: BackendNotification;
  /** It was deleted, or read: it is not shown any more. */
  gone?: boolean;
  /** Whether it came up, once it is shown. */
  confirmed?: Promise<boolean>;
  /** Puts the notification up, in the place of its last one. */
  show?: () => { noti: Notification; confirmed: Promise<boolean> };
};

/** How long after a ring the messages told have that one. */
const RING_MS = 1000;

function MessageNotifications({ shown, slot }: { shown: boolean; slot: string }) {
  const audioRef = useRef<HTMLAudioElement>(null);
  const ringRef = useRef<{ at: number; played: Promise<boolean> }>(undefined);
  const notifRef = useRef<Notification>(undefined);
  // Counts the notifications asked for, and keeps the newest one shown in
  // each place.
  const askedRef = useRef(0);
  const newestRef = useRef(new Map<string, number>());
  useEffect(() => () => notifRef.current?.close(), []);
  // The message the notification on the screen tells of, and those whose
  // notification waits for its picture.
  const toldRef = useRef<Told>(undefined);
  const comingRef = useRef(new Map<string, Told>());
  // Messages told before this device could read them.
  const sealedRef = useRef(new Set<string>());
  const account = useAccount();
  const signIn = useSignIn();
  const replica = useReplica();
  const command = useCommand();
  // Kept on the device: an event told before a reload, or before another
  // account was on the screen, is not told again.
  const deliveryLedger = useMemo(() => accountDeliveryLedger(account), [account]);
  const homeserver = useStreamValue('session', {}, account)?.homeserver;
  const mediaClient = useMemo(
    () => homeserver && makeMediaClient(homeserver, account, slot, signIn),
    [homeserver, account, slot, signIn]
  );
  const rooms = useMemo(
    () => replica.store('rooms', {}, account, signIn),
    [replica, account, signIn]
  );
  const { show: showNotifications, sound: notificationSound } = useNotifiesHere(account);
  const [showContent] = useSetting('notifyContent');
  const showContentRef = useRef(showContent);
  showContentRef.current = showContent;
  const matches = useMatches();
  const roomIdOrAlias = matches[matches.length - 1]?.params.roomIdOrAlias;
  const alias = shown && roomIdOrAlias && isRoomAlias(roomIdOrAlias) ? roomIdOrAlias : undefined;
  const aliasRoomId = useRoomIdForAlias(alias);
  const selectedRoomId = alias ? aliasRoomId : roomIdOrAlias;
  const notificationsSelected = useInboxNotificationsSelected();
  const switchTo = useSwitchAccount();
  const alive = useAlive();

  // Shows what the message on the screen says now, with a picture or a text
  // that came late, or without its text: under the same tag, while it is
  // still shown.
  const showAgain = useCallback(async (told: Told) => {
    if (!(await told.confirmed) || told.gone) return;
    if (!notifRef.current || toldRef.current !== told || !told.show) return;
    notifRef.current = told.show().noti;
  }, []);

  const takeDown = useCallback((told: Told) => {
    told.gone = true;
    if (toldRef.current !== told) return;
    notifRef.current?.close();
    notifRef.current = undefined;
    toldRef.current = undefined;
  }, []);

  const tell = useCallback(
    async (told: Told, roomName: string, roomAvatar: string | undefined, direct: boolean) => {
      const { roomId, eventId } = told;
      askedRef.current += 1;
      const turn = askedRef.current;
      const { picture, later } = await notificationPicture(mediaClient || undefined, roomAvatar, {
        id: roomId,
        name: roomName,
      });
      // The message may be read, or the account signed out, while its picture
      // was fetched.
      const wanted = async () => {
        if (!alive() || told.gone) return false;
        return command('notifications.canDeliver', { roomId, eventId });
      };
      if (!(await wanted()) || told.gone) return true;
      // Nor is one shown whose place a newer one, with its picture here
      // first, has taken: the app's is its room's, the page's the account's.
      const place = notifier() === 'app' ? roomId : '';
      if ((newestRef.current.get(place) ?? 0) > turn) return true;
      newestRef.current.set(place, turn);
      if (notifier() === 'app') {
        await showShellNotification(account, roomId, eventId, picture);
        later
          ?.then(async (arrived) => {
            if (arrived && (await wanted())) {
              await setShellNotificationPicture(account, roomId, eventId, arrived);
            }
          })
          .catch(notificationFailed);
        return true;
      }
      let icon = picture;
      const show = () => {
        const noti = new window.Notification(roomName, {
          icon: icon.toDataURL('image/png'),
          badge: LogoSVG,
          body: notificationBody(told.said, direct, showContentRef.current),
          silent: true,
          tag: `${account}:${eventId}`,
        });
        const confirmed = new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => resolve(false), 5000);
          const finish = (delivered: boolean) => {
            clearTimeout(timer);
            resolve(delivered);
          };
          const closed = () => {
            if (notifRef.current === noti) notifRef.current = undefined;
            finish(false);
          };
          noti.onshow = () => finish(true);
          noti.onclose = closed;
          noti.onerror = closed;
        });
        // A click opens the message in its room or thread, in this account,
        // whichever account is on the screen by then.
        noti.onclick = () => {
          if (!window.closed) {
            window.focus();
            switchTo(account, notifiedPlace(roomId, eventId), { notified: true }).catch(
              notificationFailed
            );
          }
          noti.close();
          if (notifRef.current === noti) notifRef.current = undefined;
        };
        return { noti, confirmed };
      };

      const { noti, confirmed } = show();
      notifRef.current?.close();
      notifRef.current = noti;
      told.confirmed = confirmed;
      told.show = show;
      toldRef.current = told;
      later
        ?.then(async (arrived) => {
          if (!arrived || !(await confirmed) || !(await wanted())) return;
          icon = arrived;
          await showAgain(told);
        })
        .catch(notificationFailed);
      return confirmed;
    },
    [mediaClient, account, switchTo, alive, command, showAgain]
  );

  const notify = useCallback(
    async (
      notification: BackendNotification,
      roomName: string,
      roomAvatar: string | undefined,
      direct: boolean
    ) => {
      const { roomId, eventId } = notification;
      const told: Told = { roomId, eventId, said: notification };
      comingRef.current.set(eventId, told);
      try {
        return await tell(told, roomName, roomAvatar, direct);
      } finally {
        if (comingRef.current.get(eventId) === told) comingRef.current.delete(eventId);
      }
    },
    [tell]
  );

  // Turned off, the one on the screen says nothing of its message either.
  useEffect(() => {
    if (!showContent && toldRef.current) showAgain(toldRef.current).catch(notificationFailed);
  }, [showContent, showAgain]);

  // Messages that come together ring once: what is told within a second of a
  // ring has that one, and shares whether the browser played it.
  const playSound = useCallback((): Promise<boolean> => {
    const audioElement = audioRef.current;
    if (!audioElement) return Promise.resolve(false);
    const at = performance.now();
    const last = ringRef.current;
    if (last && at - last.at < RING_MS) return last.played;
    audioElement.currentTime = 0;
    const played = audioElement.play().then(
      () => true,
      () => false
    );
    ringRef.current = { at, played };
    return played;
  }, []);

  const ignoredUsers = useIgnoredUsers();
  const current = {
    shown,
    selectedRoomId,
    notificationsSelected,
    showNotifications,
    notificationSound,
    notify,
    ignoredUsers,
  };
  const stateRef = useRef(current);
  stateRef.current = current;

  useEffect(() => {
    // A snapshot on this stream is one notification. Read every snapshot
    // before React or the replica batches a frame of updates.
    const waiting = new Map<string, BackendNotification>();
    let close: (() => void) | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const toldOf = (eventId: string) => {
      const told = toldRef.current;
      return told?.eventId === eventId ? told : comingRef.current.get(eventId);
    };
    const deliver = (notification: BackendNotification) => {
      const { roomId, eventId } = notification;
      if (isSealed(notification)) sealedRef.current.add(eventId);
      else if (sealedRef.current.delete(eventId)) {
        // Told before it could be read: the notification says now what the
        // message says. The desktop app puts that in by itself.
        const told = toldOf(eventId);
        if (told) {
          told.said = notification;
          if (toldRef.current === told) showAgain(told).catch(notificationFailed);
        }
        if (told || deliveryLedger.hasDesktopDelivered(eventId)) return;
      }
      const listed = rooms.get(roomId);
      if (!listed || listed.membership === 'invited') {
        waiting.set(eventId, notification);
        return;
      }
      waiting.delete(eventId);
      if (listed.membership !== 'joined' || isSpaceRoom(listed)) return;
      claimNotification(`${account}:${eventId}`, async (already, confirm) => {
        if (!alive()) return;
        // The account may have read the message or left its room while this
        // tab was waiting for room metadata or a delivery claim.
        const deliverable = await command('notifications.canDeliver', { roomId, eventId });
        if (!deliverable) return true;
        const room = rooms.get(roomId);
        if (!alive() || room?.membership !== 'joined') return;
        const now = stateRef.current;
        // Nor from someone the account ignored meanwhile, on any device.
        if (now.ignoredUsers.includes(notification.sender)) return true;
        // Its sender's mentions blocked since it was told: it goes as an
        // ordinary message of its room goes now, banner and sound alike.
        const alert: BackendNotification =
          deliverable.ordinarySound === undefined
            ? notification
            : {
                ...notification,
                matched: undefined,
                highlight: false,
                sound: deliverable.ordinarySound,
              };
        if (
          now.shown &&
          document.hasFocus() &&
          (now.selectedRoomId === roomId || now.notificationsSelected)
        ) {
          return true;
        }
        const desktop =
          now.showNotifications &&
          mayNotify() &&
          !already.desktopDeliveredAt &&
          !deliveryLedger.hasDesktopDelivered(eventId)
            ? now
                .notify(alert, room.name, roomAvatarMxc(room, room.isDirect), room.isDirect)
                .then((delivered) => {
                  if (!delivered) return false;
                  const at = Date.now();
                  if (alive()) deliveryLedger.markDesktopDelivered(eventId, at);
                  confirm('desktopDeliveredAt', at);
                  return true;
                })
                .catch((error) => {
                  notificationFailed(error);
                  return false;
                })
            : undefined;
        const sound =
          alert.sound &&
          now.notificationSound &&
          !already.soundDeliveredAt &&
          !deliveryLedger.hasSoundDelivered(eventId)
            ? playSound().then((played) => {
                if (!played) return false;
                const at = Date.now();
                if (alive()) deliveryLedger.markSoundDelivered(eventId, at);
                confirm('soundDeliveredAt', at);
                return true;
              })
            : undefined;
        const [showed, played] = await Promise.all([desktop, sound]);
        // Another tab can try an output this tab's browser refused. It
        // already knows which outputs succeeded through the claim channel.
        if (showed === false || played === false) return undefined;
        return true;
      }).catch(notificationFailed);
    };
    const open = () => {
      close = replica.client.subscribe(
        'notifications',
        {},
        account,
        {
          snapshot: (notification) => {
            if (notification) deliver(notification);
          },
          diff: () => undefined,
          end: (error) => {
            if (error.code !== 'cancelled' && error.code !== 'bad_request') {
              retry = setTimeout(open, 1000);
            }
          },
        },
        signIn
      );
    };
    // A room and its first notification can travel on different streams.
    // Try the notification once its room is present in this account's store.
    const stop = rooms.subscribe(() => {
      waiting.forEach((notification) => {
        const room = rooms.get(notification.roomId);
        if (room && room.membership !== 'invited') deliver(notification);
      });
    });
    replica.retain(rooms);
    open();
    return () => {
      close?.();
      clearTimeout(retry);
      stop();
      replica.release(rooms);
    };
  }, [account, signIn, replica, rooms, playSound, alive, command, deliveryLedger, showAgain]);

  // The notification of a message that is deleted goes at once.
  useEffect(() => {
    let close: (() => void) | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const open = () => {
      close = replica.client.subscribe(
        'readElsewhere',
        {},
        account,
        {
          snapshot: (gone) => {
            const eventId = gone?.eventId;
            if (!eventId) return;
            const coming = comingRef.current.get(eventId);
            if (coming) coming.gone = true;
            if (toldRef.current?.eventId === eventId) takeDown(toldRef.current);
          },
          diff: () => undefined,
          end: (error) => {
            if (error.code !== 'cancelled' && error.code !== 'bad_request') {
              retry = setTimeout(open, 1000);
            }
          },
        },
        signIn
      );
    };
    open();
    return () => {
      close?.();
      clearTimeout(retry);
    };
  }, [account, signIn, replica, takeDown]);

  // A notification goes once its message is read, here or on another
  // device: its room changes then.
  useEffect(() => {
    let seen: unknown;
    const stop = rooms.subscribe(() => {
      const told = toldRef.current;
      if (!told || !notifRef.current) return;
      const room = rooms.get(told.roomId);
      if (room === seen) return;
      seen = room;
      const { roomId, eventId } = told;
      command('notifications.canDeliver', { roomId, eventId }).then(
        (unread) => {
          // Another message's may be on the screen by now.
          if (!unread) takeDown(told);
        },
        () => undefined
      );
    });
    replica.retain(rooms);
    return () => {
      stop();
      replica.release(rooms);
    };
  }, [rooms, replica, command, takeDown]);

  return (
    // eslint-disable-next-line jsx-a11y/media-has-caption
    <audio ref={audioRef} style={{ display: 'none' }}>
      <source src={NotificationSound} type="audio/ogg" />
    </audio>
  );
}

/**
 * The request of a new sign-in of the account to be verified by this device:
 * the open account's page shows it where the user looks; one that comes while
 * the window is away, or for another account, is told by a notification,
 * which opens it.
 */
function SignInNotifications({ shown }: { shown?: string }) {
  const audioRef = useRef<HTMLAudioElement>(null);
  const account = useAccount();
  const verification = useStreamValue('verification', {}, account) ?? undefined;
  const verifiedHere = deviceVerification(useShownSessionVerification(account));
  const { show: showNotifications, sound: notificationSound } = useNotifiesHere(account);
  const open = useOpenVerification(shown);
  const alive = useAlive();
  const notificationRef = useRef<Notification>(undefined);
  const close = useCallback(() => {
    notificationRef.current?.close();
    notificationRef.current = undefined;
  }, []);

  const waits = signInRequest(verification, account) === 'waiting';
  const flowId = waits && verifiedHere !== undefined ? verification?.flowId : undefined;
  const current = { verification, verifiedHere, showNotifications, notificationSound, shown };
  const stateRef = useRef(current);
  stateRef.current = current;

  // It goes once it was answered, given up or ran out.
  useEffect(() => (waits ? close : undefined), [waits, close]);
  useEffect(() => {
    if (!flowId) return;
    const tell = (asked: Verification, verified: boolean) => {
      const { title, body } = signInNotice(asked, verified);
      const noti = new window.Notification(title, {
        icon: AppIconSVG,
        badge: LogoSVG,
        body,
        silent: true,
        tag: `dirac-verification:${account}`,
      });
      noti.onclick = () => {
        if (!window.closed) {
          window.focus();
          open(account).catch(notificationFailed);
        }
        noti.close();
      };
      close();
      notificationRef.current = noti;
    };
    claimNotification(`verification:${account}:${flowId}`, () => {
      const now = stateRef.current;
      // Another tab may still take it.
      if (!alive() || now.verification?.flowId !== flowId) return undefined;
      // The page in front of the user shows the request itself.
      if (now.shown === account && document.hasFocus()) return true;
      if (now.notificationSound) audioRef.current?.play().catch(() => undefined);
      if (now.showNotifications && mayNotify()) {
        if (notifier() === 'app') showShellSignInNotification(account).catch(notificationFailed);
        else tell(now.verification, now.verifiedHere === true);
      }
      return true;
    }).catch(notificationFailed);
  }, [account, flowId, alive, open, close]);

  return (
    // eslint-disable-next-line jsx-a11y/media-has-caption
    <audio ref={audioRef} style={{ display: 'none' }}>
      <source src={InviteSound} type="audio/ogg" />
    </audio>
  );
}

/** Keeps delivery attached to each sign-in while the page switches accounts. */
export function AccountNotifications({
  accounts,
  shown,
}: {
  accounts: readonly AccountSummary[];
  shown?: string;
}) {
  // On Android and iOS notifications show without the page; a browser tab of
  // the desktop app leaves it to the app's window, so that each shows once.
  if (notifiesNatively() || !notifiesHere()) return null;
  return accounts.filter(showableAccount).map(({ account, signIn, slot }) => (
    <AccountProvider key={signIn ?? slot} account={account} signIn={signIn}>
      <InviteNotifications />
      <SignInNotifications shown={shown} />
      <MessageNotifications slot={slot} shown={shown === account} />
    </AccountProvider>
  ));
}

/**
 * What the client does besides showing pages: the settings that reach the
 * whole document, the unread mark on the tab and the taskbar, and the
 * settings of the notifications a phone shows by itself.
 */
export function ClientNonUIFeatures() {
  useRefuseStrayFiles();
  return (
    <>
      <PageZoomFeature />
      <ImageHoverFitFeature />
      <FaviconUpdater />
      <NativeNotifier />
    </>
  );
}
