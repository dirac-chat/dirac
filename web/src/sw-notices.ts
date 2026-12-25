// The notifications the service worker shows for the pages: where a browser
// takes them from a worker alone, and those of a page that closed. A click
// is told to a page that is open, or opens one (`app/notifications/notices.ts`).

/** What a notification opens: a room at a message, or a page of an account. */
export type NoticeOpens = {
  account: string;
  opens: 'room' | 'invites' | 'verification';
  roomId?: string;
  eventId?: string;
};

/** What `value`, from a notification or an address, names to open. */
export const noticeOpens = (value: unknown): NoticeOpens | undefined => {
  if (!value || typeof value !== 'object') return undefined;
  const { account, opens, roomId, eventId } = value as Record<string, unknown>;
  if (typeof account !== 'string') return undefined;
  if (opens !== 'room') {
    return opens === 'invites' || opens === 'verification' ? { account, opens } : undefined;
  }
  if (typeof roomId !== 'string') return undefined;
  return { account, opens, roomId, eventId: typeof eventId === 'string' ? eventId : undefined };
};

const PARAM = 'notice';

/** The address a page is opened at for a click. */
export const addressForNotice = (base: string, opens: NoticeOpens): string => {
  const url = new URL(base);
  url.searchParams.set(PARAM, JSON.stringify(opens));
  return url.href;
};

/** The address without what a click opens, and that. */
export const noticeInAddress = (
  href: string
): { rest: string; opens: NoticeOpens | undefined } | undefined => {
  const url = new URL(href);
  const text = url.searchParams.get(PARAM);
  if (text === null) return undefined;
  url.searchParams.delete(PARAM);
  try {
    return { rest: url.href, opens: noticeOpens(JSON.parse(text)) };
  } catch {
    return { rest: url.href, opens: undefined };
  }
};

/** How long a page has to take a click: one of an older version never does. */
const PAGE_PATIENCE_MS = 700;

type Page = Pick<WindowClient, 'postMessage' | 'focus' | 'focused' | 'visibilityState'>;

const takenBy = (page: Page, opens: NoticeOpens): Promise<boolean> =>
  new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    const done = (taken: boolean) => {
      port1.close();
      resolve(taken);
    };
    const timer = setTimeout(() => done(false), PAGE_PATIENCE_MS);
    port1.onmessage = () => {
      clearTimeout(timer);
      done(true);
    };
    page.postMessage({ type: 'noticeClicked', opens }, [port2]);
  });

const inUse = (page: Page) => (page.focused ? 2 : Number(page.visibilityState === 'visible'));

/**
 * Tells a click to the page most in use that takes it, or opens a page for
 * it. One is asked after the other: it opens in one page only.
 */
export const openNotice = async (
  opens: NoticeOpens,
  pages: readonly Page[],
  openPage: () => Promise<unknown>
): Promise<void> => {
  const [first, ...others] = [...pages].sort((a, b) => inUse(b) - inUse(a));
  if (!first) await openPage();
  else if (await takenBy(first, opens)) await first.focus();
  else await openNotice(opens, others, openPage);
};
