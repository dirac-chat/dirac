import React, { useCallback, useEffect, useMemo, useRef } from 'react';
import AppIcon from '../../../../public/res/android/android-chrome-192x192.png';
import type {
  AccountSummary,
  Notification,
  ReadElsewhere,
  RoomSummary,
} from '../../../backend/protocol.gen';
import {
  AccountProvider,
  useAccount,
  useBackend,
  useCommand,
  useReplica,
  useShownSessionVerification,
  useSignIn,
  useStreamValue,
} from '../../../backend/hooks';
import { deviceVerification } from '../../features/recovery/recoveryNeed';
import { notifier, notifiesHere, notifiesNatively } from '../../host/ways';
import { useInboxNotificationsSelected } from '../../hooks/router/useInbox';
import { useSelectedRoom } from '../../hooks/router/useSelectedRoom';
import { useIgnoredUsers } from '../../hooks/useIgnoredUsers';
import { useOpenVerification } from '../../hooks/useOpenVerification';
import { useSwitchAccount } from '../../hooks/useSwitchAccount';
import { claimNotification } from '../../notifications/backend';
import { accountDeliveryLedger } from '../../notifications/delivery';
import { type InviteMemory, inviteNotices, invitesBody } from '../../notifications/inviteNotices';
import { messageNotices, type MessageNoticesIO } from '../../notifications/messageNotices';
import {
  type Notice,
  type NoticeOpens,
  noticesLeft,
  onNoticeClick,
  showNotice,
} from '../../notifications/notices';
import { takeNoticeAtStart } from '../../notifications/noticeAtStart';
import { loadNoticeSounds, playNoticeSound } from '../../notifications/sounds';
import { accountOpening, showableAccount } from '../../state/backend';
import { useNotifiesHere, useQuietHere } from '../../state/hooks/notifiesHere';
import { useSetting } from '../../state/preferences';
import { roomAvatarMxc } from '../../state/rooms';
import { notifiedPlace } from '../../state/notificationTap';
import { signInNotice, signInRequest } from '../../state/verificationRequest';
import {
  type ShellNotificationClick,
  onShellNotificationClick,
  setShellNotificationPicture,
  setShellNotificationSettings,
  showShellInviteNotification,
  showShellNotification,
  showShellSignInNotification,
} from '../../utils/desktop';
import { notificationPicture } from '../../utils/media/avatarNotification';
import { makeMediaClient } from '../../utils/media/mediaClient';
import { usePageCovered } from '../../utils/pageCover';
import { windowInFront } from '../../utils/userAtWindow';

const warn = (error: unknown) => {
  // eslint-disable-next-line no-console
  console.warn('a notification failed', error);
};

/** Runs what the desktop app does; whether it did. */
const byApp = (done: Promise<void>): Promise<boolean> =>
  done.then(
    () => true,
    (error) => {
      warn(error);
      return false;
    }
  );

/** The value of `value` in the latest render, for what runs outside of one. */
const useLatest = <T,>(value: T) => {
  const latest = useRef(value);
  latest.current = value;
  return latest;
};

/** Another tab that told the same moments ago counts; one long past was another one. */
const LATELY_MS = 60_000;
const lately = (at = 0): boolean => Date.now() - at < LATELY_MS;

/** Lets one tab show a notification and play the sound that go with a request. */
const announce = (
  id: string,
  wants: { show: boolean; sound: boolean },
  show: () => Promise<boolean>
): void => {
  claimNotification(id, async (previous, confirm) => {
    const once = async (
      channel: 'desktopDeliveredAt' | 'soundDeliveredAt',
      wanted: boolean,
      run: () => Promise<boolean>
    ) => {
      if (!wanted || lately(previous[channel])) return true;
      const done = await run();
      if (done) confirm(channel, Date.now());
      return done;
    };
    const done = await Promise.all([
      once('desktopDeliveredAt', wants.show, show),
      once('soundDeliveredAt', wants.sound, () => playNoticeSound('invite')),
    ]);
    return done.every(Boolean) ? true : undefined;
  }).catch(warn);
};

/** How long a stream that ended waits before it is opened again. */
const REOPEN_MS = 5_000;

/** What each value of a stream is that carries news, not a state. */
type News = { notifications: Notification; readElsewhere: ReadElsewhere };

/**
 * Hears every value the backend sends on a stream of news for the account:
 * read as a state, all but the last of those that come between two renders
 * would be lost.
 */
const useEveryNews = <S extends keyof News>(stream: S, hear: (news: News[S]) => void) => {
  const backend = useBackend();
  const account = useAccount();
  const signIn = useSignIn();
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let close: () => void = () => undefined;
    const open = () => {
      close = backend.subscribe(
        stream,
        {},
        account,
        {
          snapshot: (news) => {
            if (news) hear(news as News[S]);
          },
          diff: () => undefined,
          end: () => {
            timer = setTimeout(open, REOPEN_MS);
          },
        },
        signIn
      );
    };
    open();
    return () => {
      clearTimeout(timer);
      close();
    };
  }, [backend, account, signIn, stream, hear]);
};

type NoticesProps = {
  summary: AccountSummary;
  /** The account is the one on the screen. */
  open: boolean;
};

const messageOpens = (account: string, roomId: string, eventId: string): NoticeOpens => ({
  account,
  opens: 'room',
  roomId,
  eventId,
});

function MessageNotices({ summary, open }: NoticesProps) {
  const { account, homeserver, slot, signIn } = summary;
  const command = useCommand();
  const replica = useReplica();
  const { show, sound } = useNotifiesHere(account);
  const [content] = useSetting('notifyContent');
  const openRoom = useSelectedRoom();
  const listOpen = useInboxNotificationsSelected();
  const covered = usePageCovered();
  const ignored = useIgnoredUsers();
  const latest = useLatest({ show, sound, content, open, openRoom, listOpen, covered, ignored });
  const app = notifier() === 'app';

  const notices = useMemo(() => {
    const rooms = replica.store('rooms', {}, account, signIn);
    const media = homeserver ? makeMediaClient(homeserver, account, slot, signIn) : undefined;
    const io: MessageNoticesIO = {
      room: rooms.get,
      wants: () => latest.current,
      inFront: (roomId) => {
        const now = latest.current;
        const seen = now.listOpen || now.openRoom === roomId;
        return now.open && seen && !now.covered && windowInFront();
      },
      ignores: (sender) => latest.current.ignored.includes(sender),
      canDeliver: (roomId, eventId) => command('notifications.canDeliver', { roomId, eventId }),
      picture: (room: RoomSummary) =>
        notificationPicture(media, roomAvatarMxc(room, room.isDirect), {
          id: (room.isDirect && room.dmPartner) || room.roomId,
          name: room.name,
        }),
      show: async ({ roomId, eventId }, room, body, { picture, later }) => {
        if (app) {
          if (!(await byApp(showShellNotification(account, roomId, eventId, picture)))) {
            return undefined;
          }
          later?.then((late) => {
            if (late) byApp(setShellNotificationPicture(account, roomId, eventId, late));
          });
          // The app takes it away and changes what it says by itself.
          return {};
        }
        const notice = await showNotice(
          { title: room.name, body, icon: picture.toDataURL(), tag: `${account}:${eventId}` },
          messageOpens(account, roomId, eventId)
        );
        later?.then((late) => {
          if (late) notice?.change({ icon: late.toDataURL() });
        });
        return (
          notice && { say: (text) => notice.change({ body: text }), close: () => notice.close() }
        );
      },
      play: () => playNoticeSound('message'),
      claim: claimNotification,
      ledger: accountDeliveryLedger(account),
    };
    return { ...messageNotices(io), rooms };
  }, [replica, command, account, signIn, homeserver, slot, latest, app]);

  useEffect(() => {
    const { rooms, roomsChanged } = notices;
    replica.retain(rooms);
    const stopRooms = rooms.subscribe(roomsChanged);
    if (!app) {
      noticesLeft(account).then((left) =>
        left.forEach(({ opens: { roomId, eventId }, notice }) => {
          if (roomId && eventId) notices.adopt(roomId, eventId, notice);
        })
      );
    }
    return () => {
      stopRooms();
      replica.release(rooms);
      notices.stop();
    };
  }, [notices, replica, account, app]);

  useEveryNews('notifications', notices.hear);
  useEveryNews('readElsewhere', notices.readElsewhere);

  useEffect(() => notices.settingsChanged(), [show, content, notices]);
  return null;
}

/** The one notification an account has of its kind: another takes its place. */
const useOneNotice = () => {
  const shown = useRef<Notice>(undefined);
  const close = useCallback(() => {
    shown.current?.close();
    shown.current = undefined;
  }, []);
  useEffect(() => close, [close]);
  const put = useCallback(
    async (title: string, body: string, opens: NoticeOpens): Promise<boolean> => {
      const kind = opens.opens === 'invites' ? 'invites' : 'verification';
      const notice = await showNotice(
        { title, body, icon: AppIcon, tag: `dirac-${kind}:${opens.account}` },
        opens
      );
      if (!notice) return false;
      shown.current = notice;
      return true;
    },
    []
  );
  return { put, close };
};

/** By sign-in, for as long as the page is open. */
const inviteMemories = new Map<string, InviteMemory>();

const inviteMemoryOf = (key: string): InviteMemory => {
  const memory = inviteMemories.get(key) ?? { gone: new Map() };
  inviteMemories.set(key, memory);
  return memory;
};

function InviteNotices() {
  const account = useAccount();
  const signIn = useSignIn();
  const replica = useReplica();
  const here = useNotifiesHere(account);
  const wants = useLatest(here);
  const { put, close } = useOneNotice();

  useEffect(() => {
    const store = replica.store('rooms', {}, account, signIn);
    // It can say that the list is whole after the list came, and that it is
    // not any more just before a room goes: read as it is now, not as drawn.
    const session = replica.store('session', {}, account, signIn);
    const follow = inviteNotices({
      rooms: store.all,
      complete: () => session.get()?.roomListLoaded === true && store.status === 'ready',
      memory: inviteMemoryOf(`${account}\n${signIn ?? ''}`),
      // Each by itself: another tab may hear of several at once, or late.
      claim: (roomId, wentAt, take) => {
        claimNotification(`invites:${account}:${roomId}`, (previous, confirm) => {
          if ((previous.desktopDeliveredAt ?? 0) > wentAt) return true;
          if (!take()) return undefined;
          confirm('desktopDeliveredAt', Date.now());
          return true;
        }).catch(warn);
      },
      tell: (roomIds) => {
        const { show, sound } = wants.current;
        if (sound) playNoticeSound('invite');
        if (!show) return;
        if (notifier() === 'app') byApp(showShellInviteNotification(account));
        else put('Invitation', invitesBody(roomIds.length), { account, opens: 'invites' });
      },
      over: close,
    });
    replica.retain(store);
    replica.retain(session);
    follow.changed();
    const stopRooms = store.subscribe(follow.changed);
    const stopSession = session.subscribe(follow.changed);
    return () => {
      stopRooms();
      stopSession();
      follow.stop();
      replica.release(store);
      replica.release(session);
    };
  }, [replica, account, signIn, wants, put, close]);

  useEffect(() => {
    if (!here.show) close();
  }, [here.show, close]);
  return null;
}

function SignInNotices({ open }: { open: boolean }) {
  const account = useAccount();
  const here = useNotifiesHere(account);
  const verification = useStreamValue('verification', {}, account);
  const verified = deviceVerification(useShownSessionVerification(account));
  const { put, close } = useOneNotice();
  const waiting =
    // Told once it is known whether this device is verified: the words differ.
    verified !== undefined && signInRequest(verification, account) === 'waiting'
      ? verification?.flowId
      : undefined;
  const latest = useLatest({ here, open, verification, verified });

  useEffect(() => {
    const now = latest.current;
    if (!waiting || !now.verification) return undefined;
    // Its dialog is in front of the person already.
    if (now.open && windowInFront()) return undefined;
    const { title, body } = signInNotice(now.verification, now.verified === true);
    announce(`verification:${account}:${waiting}`, now.here, () =>
      notifier() === 'app'
        ? byApp(showShellSignInNotification(account))
        : put(title, body, { account, opens: 'verification' })
    );
    return close;
  }, [account, waiting, latest, put, close]);

  useEffect(() => {
    if (!here.show) close();
  }, [here.show, close]);
  return null;
}

/** Opens what a notification tells of that is clicked. */
function NoticeClicks({ shown }: { shown?: string }) {
  const switchAccount = useSwitchAccount();
  const openVerification = useOpenVerification(shown);
  const open = useLatest(({ account, opens, roomId, eventId }: ShellNotificationClick) => {
    const notified = { notified: true };
    let opened: Promise<unknown> = Promise.resolve();
    if (opens === 'verification') opened = openVerification(account);
    else if (opens === 'invites') {
      opened = switchAccount(account, { kind: 'invites' }, notified);
    } else if ((opens === 'room' || opens === 'call') && roomId) {
      // The card of a ring shows over its room.
      opened = switchAccount(account, notifiedPlace(roomId, eventId), notified);
    } else if (account !== shown) {
      opened = switchAccount(account, { kind: 'home' }, notified);
    }
    opened.catch(warn);
  });

  useEffect(() => {
    const clicked = (click: ShellNotificationClick) => open.current(click);
    const atStart = takeNoticeAtStart();
    if (atStart) clicked(atStart);
    return notifier() === 'app' ? onShellNotificationClick(clicked) : onNoticeClick(clicked);
  }, [open]);
  return null;
}

/** Keeps the desktop app at the switches of this device. */
function AppNoticeSettings() {
  const [show] = useSetting('notifyHere');
  const [content] = useSetting('notifyContent');
  const quiet = useQuietHere();
  useEffect(() => {
    setShellNotificationSettings(show, content, [...quiet]).catch(warn);
  }, [show, content, quiet]);
  return null;
}

/**
 * Tells the news of every signed-in account while the person does not see
 * it: messages, invitations and sign-ins to verify, by a notification and a
 * sound. In a browser and in the desktop app's window; on a phone the system tells
 * them, and a browser tab of the desktop app leaves them to its
 * window.
 */
export function AccountNotifications({
  accounts,
  shown,
}: {
  accounts: readonly AccountSummary[];
  shown?: string;
}) {
  const here = !notifiesNatively() && notifiesHere();
  useEffect(() => {
    if (here) loadNoticeSounds();
  }, [here]);
  if (!here) return null;
  // The one on the screen also while it starts again: what it told stays.
  const told = accounts.filter(
    (one) => showableAccount(one) || (one.account === shown && accountOpening(one) === 'waiting')
  );
  return (
    <>
      <NoticeClicks shown={shown} />
      {notifier() === 'app' && <AppNoticeSettings />}
      {told.map((summary) => (
        <AccountProvider
          key={summary.signIn ?? summary.slot}
          account={summary.account}
          signIn={summary.signIn}
        >
          <MessageNotices summary={summary} open={summary.account === shown} />
          <InviteNotices />
          <SignInNotices open={summary.account === shown} />
        </AccountProvider>
      ))}
    </>
  );
}
