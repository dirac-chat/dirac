import { NoticeOpens, noticeOpens } from '../../sw-notices';
import { isAndroid } from '../utils/user-agent';
import { notificationPermission } from '../utils/dom';

/**
 * What the page shows as the browser's notifications. The page makes them
 * itself where the browser lets it; Chrome on Android refuses that and takes
 * them from the service worker alone. A page that closes leaves its own to
 * the worker, so that a click still opens what they tell of.
 */

export type { NoticeOpens };

export type NoticeText = {
  title: string;
  body: string;
  icon?: string;
  /** Names it: another one with the same name takes its place. */
  tag: string;
};

export type Notice = {
  /** Says something else, without drawing the attention again. */
  change: (text: Partial<Pick<NoticeText, 'body' | 'icon'>>) => void;
  close: () => void;
};

/** How long the worker has to say that it knows about notifications. */
const WORKER_PATIENCE_MS = 2_000;
/** A browser that does not say whether it showed one did. */
const SHOWN_WITHIN_MS = 5_000;

const badge = new URL(
  '../../../public/res/android/android-chrome-96x96.png',
  import.meta.url
).toString();

/** The system plays no sound: the page plays Dirac's own. */
const optionsOf = ({ body, icon, tag }: NoticeText, opens: NoticeOpens): NotificationOptions => ({
  body,
  icon,
  tag,
  badge,
  silent: true,
  data: opens,
});

const listeners = new Set<(opens: NoticeOpens) => void>();
const clicked = (opens: NoticeOpens) => listeners.forEach((listener) => listener(opens));

/** Workers that said that they know, each asked once until it does. */
const knowing = new WeakSet<ServiceWorker>();

const knows = (worker: ServiceWorker): Promise<boolean> =>
  new Promise((resolve) => {
    if (knowing.has(worker)) {
      resolve(true);
      return;
    }
    const { port1, port2 } = new MessageChannel();
    const done = (answer: boolean) => {
      port1.close();
      if (answer) knowing.add(worker);
      resolve(answer);
    };
    const timer = setTimeout(() => done(false), WORKER_PATIENCE_MS);
    port1.onmessage = () => {
      clearTimeout(timer);
      done(true);
    };
    worker.postMessage({ type: 'knowsNotices' }, [port2]);
  });

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** The service worker, if it shows notifications: that of an older version does not. */
const noticeWorker = async (): Promise<ServiceWorkerRegistration | undefined> => {
  try {
    const registration = await navigator.serviceWorker?.getRegistration();
    if (!registration) return undefined;
    // On the first visit it is still being installed.
    if (!registration.active) {
      await Promise.race([navigator.serviceWorker.ready, wait(WORKER_PATIENCE_MS)]);
    }
    const worker = registration.active;
    return worker && (await knows(worker)) ? registration : undefined;
  } catch {
    return undefined;
  }
};

const closeByWorker = async (registration: ServiceWorkerRegistration, tag: string) =>
  (await registration.getNotifications({ tag })).forEach((notification) => notification.close());

/** Those the page made that are on the screen, for the worker once the page goes. */
const ownOnScreen = new Map<string, { text: NoticeText; opens: NoticeOpens; close: () => void }>();

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => {
    const worker = navigator.serviceWorker?.controller;
    if (!worker || !knowing.has(worker) || ownOnScreen.size === 0) return;
    worker.postMessage({
      type: 'showNotices',
      notices: Array.from(ownOnScreen.values(), ({ text, opens }) => ({
        title: text.title,
        options: optionsOf(text, opens),
      })),
    });
    // The browser would keep them beside the worker's, though they are named alike.
    [...ownOnScreen.values()].forEach(({ close }) => close());
  });
}

/** One the page makes itself; undefined where the browser showed none. */
const showByPage = async (first: NoticeText, opens: NoticeOpens): Promise<Notice | undefined> => {
  let text = first;
  let shown: Notification;
  let gone = false;

  const make = (): Promise<boolean> => {
    const notification = new Notification(text.title, optionsOf(text, opens));
    shown = notification;
    const leave = () => {
      if (shown !== notification) return;
      gone = true;
      ownOnScreen.delete(text.tag);
    };
    notification.onclick = () => {
      notification.close();
      leave();
      window.focus();
      clicked(opens);
    };
    notification.onclose = leave;
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(true), SHOWN_WITHIN_MS);
      const answer = (yes: boolean) => {
        clearTimeout(timer);
        resolve(yes);
      };
      notification.onshow = () => answer(true);
      notification.onerror = () => answer(false);
    });
  };

  const close = () => {
    gone = true;
    ownOnScreen.delete(text.tag);
    shown.close();
  };

  if (!(await make())) return undefined;
  if (!gone) ownOnScreen.set(text.tag, { text, opens, close });
  // Asked now, so that it is known by the time the page closes.
  noticeWorker();
  return {
    change: (next) => {
      if (gone) return;
      text = { ...text, ...next };
      make();
      ownOnScreen.set(text.tag, { text, opens, close });
    },
    close,
  };
};

const byWorker = (
  registration: ServiceWorkerRegistration,
  first: NoticeText,
  opens: NoticeOpens
): Notice => {
  let text = first;
  return {
    change: async (next) => {
      text = { ...text, ...next };
      const [there] = await registration.getNotifications({ tag: text.tag });
      if (there) await registration.showNotification(text.title, optionsOf(text, opens));
    },
    close: () => {
      closeByWorker(registration, text.tag);
    },
  };
};

/** Whether the browser lets the page make notifications at all; it says so only by failing. */
const pageMayShow = (): boolean => !isAndroid();

/** Shows a notification; undefined where the browser showed none. */
export const showNotice = async (
  text: NoticeText,
  opens: NoticeOpens
): Promise<Notice | undefined> => {
  if (!notificationPermission('granted')) return undefined;
  try {
    return await showByPage(text, opens);
  } catch {
    // Refused to a page.
  }
  const registration = await noticeWorker();
  if (!registration) return undefined;
  try {
    await registration.showNotification(text.title, optionsOf(text, opens));
  } catch {
    return undefined;
  }
  return byWorker(registration, text, opens);
};

/** Whether this browser shows Dirac's notifications once the user allowed them. */
export const browserShowsNotices = async (): Promise<boolean> =>
  'Notification' in window && (pageMayShow() || (await noticeWorker()) !== undefined);

/** What the worker still shows of the account, as from a page that is gone. */
export const noticesLeft = async (
  account: string
): Promise<{ opens: NoticeOpens; notice: Notice }[]> => {
  const registration = await noticeWorker();
  if (!registration) return [];
  return (await registration.getNotifications()).flatMap(({ title, body, icon, tag, data }) => {
    const opens = noticeOpens(data);
    if (opens?.account !== account) return [];
    return [{ opens, notice: byWorker(registration, { title, body, icon, tag }, opens) }];
  });
};

/** Calls `listener` with what each notification opens that is clicked. */
export const onNoticeClick = (listener: (opens: NoticeOpens) => void): (() => void) => {
  const fromWorker = (event: MessageEvent) => {
    const { type, opens } = (event.data ?? {}) as { type?: string; opens?: unknown };
    const named = type === 'noticeClicked' ? noticeOpens(opens) : undefined;
    if (!named) return;
    // Taken: the worker asks no other page.
    event.ports[0]?.postMessage(true);
    listener(named);
  };
  listeners.add(listener);
  navigator.serviceWorker?.addEventListener('message', fromWorker);
  return () => {
    listeners.delete(listener);
    navigator.serviceWorker?.removeEventListener('message', fromWorker);
  };
};
