/**
 * An account's answer to whether links in its encrypted rooms get previews.
 * A preview asks the account's homeserver to fetch the link, so the answer
 * is the account's own: another account on the device has another
 * homeserver, and is asked on its own.
 */
export type EncUrlPreviewAnswer = {
  /** The account was asked and answered, or chose in Settings. */
  decided: boolean;
  show: boolean;
};

const NOT_ASKED: EncUrlPreviewAnswer = { decided: false, show: false };

const STORE_KEY = 'encUrlPreview';

const storeKey = (account: string): string => `${STORE_KEY}${account}`;

/** Whether the storage keeps an account's answer under this key. */
export const isEncUrlPreviewKey = (key: string): boolean => key.startsWith(STORE_KEY);

/**
 * The answer as stored now, unparsed. Read at every use and never kept: the
 * answer can be forgotten in another tab while this one was not listening.
 */
export const encUrlPreviewSnapshot = (account: string): string | null => {
  try {
    return localStorage.getItem(storeKey(account));
  } catch {
    return null;
  }
};

export const parseEncUrlPreview = (stored: string | null): EncUrlPreviewAnswer => {
  try {
    const parsed = JSON.parse(stored ?? 'null') as Partial<
      Record<keyof EncUrlPreviewAnswer, unknown>
    > | null;
    if (!parsed) return NOT_ASKED;
    return { decided: parsed.decided === true, show: parsed.show === true };
  } catch {
    return NOT_ASKED;
  }
};

/** The answer of one account, as stored on this device now. */
export const readEncUrlPreview = (account: string): EncUrlPreviewAnswer =>
  parseEncUrlPreview(encUrlPreviewSnapshot(account));

const listeners = new Set<() => void>();
const changed = () => listeners.forEach((listener) => listener());

/**
 * Hears of every change to the answers and to the prompt's dismissals, made
 * in this tab or, through the storage, in another.
 */
export const subscribeEncUrlPreview = (listener: () => void): (() => void) => {
  listeners.add(listener);
  window.addEventListener('storage', listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', listener);
  };
};

/** Keeps an account's answer. */
export const chooseEncUrlPreview = (account: string, show: boolean) => {
  try {
    localStorage.setItem(storeKey(account), JSON.stringify({ decided: true, show }));
  } catch {
    // Storage unavailable: the account is asked again.
  }
  changed();
};

// This tab, among the tabs of the page. Sending the prompt away unanswered
// holds in the tab where it was done, until the next launch: the tab is
// noted in the account's stored record, beside the answer, so that whatever
// removes the record (the account's removal, in any tab) takes the
// dismissal with it, in every tab.
const TAB = (() => {
  try {
    return crypto.randomUUID();
  } catch {
    return `${Date.now()}-${Math.random()}`;
  }
})();
// The most tabs a record notes; the oldest go first.
const MAX_DISMISSED_TABS = 16;

const dismissedTabs = (stored: string | null): string[] => {
  try {
    const parsed = JSON.parse(stored ?? 'null') as { dismissedIn?: unknown } | null;
    const tabs = parsed?.dismissedIn;
    return Array.isArray(tabs) ? tabs.filter((tab): tab is string => typeof tab === 'string') : [];
  } catch {
    return [];
  }
};

// Dismissals kept only here, when the storage cannot be written, with the
// record as it was stored then: one that changes or goes (the account's
// removal in another tab) takes the dismissal with it, as it would the
// stored one.
const dismissedHere = new Map<string, string | null>();

export const encUrlPreviewPromptDismissed = (account: string): boolean => {
  const stored = encUrlPreviewSnapshot(account);
  return (
    (dismissedHere.has(account) && dismissedHere.get(account) === stored) ||
    dismissedTabs(stored).includes(TAB)
  );
};

export const dismissEncUrlPreviewPrompt = (account: string) => {
  const stored = encUrlPreviewSnapshot(account);
  if (!parseEncUrlPreview(stored).decided) {
    const tabs = [...dismissedTabs(stored).filter((tab) => tab !== TAB), TAB];
    try {
      localStorage.setItem(
        storeKey(account),
        JSON.stringify({ ...NOT_ASKED, dismissedIn: tabs.slice(-MAX_DISMISSED_TABS) })
      );
    } catch {
      dismissedHere.set(account, stored);
    }
  }
  changed();
};

/** Drops an account's answer, as when the account is removed from the device. */
export const forgetEncUrlPreview = (account: string) => {
  try {
    localStorage.removeItem(storeKey(account));
  } catch {
    // Storage unavailable: nothing was kept.
  }
  dismissedHere.delete(account);
  changed();
};

type PreviewRoom = { encrypted: boolean; encryptionKnown: boolean };

/**
 * Whether links in a room's messages get previews. None while the room's
 * encryption is not known: it may be encrypted, and the account may not
 * have agreed to previews there.
 */
export const linkPreviewsShown = (
  room: PreviewRoom | undefined,
  urlPreview: boolean,
  encUrlPreview: boolean
): boolean => {
  if (!room?.encryptionKnown) return false;
  return room.encrypted ? encUrlPreview : urlPreview;
};
