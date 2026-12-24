// The sign-ins that this tab's sign-in pages sent, one after another. The one
// sent last is the one that counts: once it signed in, those before it are
// given up. Until then they stand, so that one of them still opens if the
// later one is refused.

export type PageSignIn = {
  /** The pending account it runs on, once it has one. */
  key?: string;
  /** Whom it signed in, once it did: until then it is under way. */
  account?: string;
  /** Its account is being opened. */
  opened?: boolean;
  /** How its form hears that another took its place. */
  replaced: Set<() => void>;
};

let line: PageSignIn[] = [];
/** Whom the ones given up had signed in: signed out again, so never opened. */
const givenUp = new Set<string>();
const waiting = new Set<() => void>();

const changed = (): void => {
  const waited = Array.from(waiting);
  waiting.clear();
  waited.forEach((goOn) => goOn());
};

/** A sign-in is being sent: it stands behind all before it from here on. */
export const announceSignIn = (key?: string): PageSignIn => {
  const signIn: PageSignIn = { key, replaced: new Set() };
  line.push(signIn);
  return signIn;
};

/** Sent once more, as what the person did last. */
export const sentAgain = (signIn: PageSignIn): void => {
  line = [...line.filter((one) => one !== signIn), signIn];
  changed();
};

export const signInOn = (key: string): PageSignIn | undefined =>
  line.find((one) => one.key === key);

/** Every sign-in that is not over, in the order they were sent. */
export const signInsSent = (): PageSignIn[] => [...line];

export const signInsBefore = (signIn: PageSignIn): PageSignIn[] =>
  line.slice(0, Math.max(0, line.indexOf(signIn)));

/** It signed `account` in, which may open once none sent after it is under way. */
export const signInAnswered = (signIn: PageSignIn, account: string): void => {
  Object.assign(signIn, { account });
  givenUp.delete(account);
  changed();
};

/** Refused, or opened: it does not count any more. */
export const signInOver = (signIn: PageSignIn): void => {
  line = line.filter((one) => one !== signIn);
  changed();
};

/** One sent after it signed in: its account does not open. */
export const signInReplaced = (signIn: PageSignIn): void => {
  if (signIn.account !== undefined) givenUp.add(signIn.account);
  signInOver(signIn);
  signIn.replaced.forEach((replaced) => replaced());
};

/** When the account that a sign-in of the pages came to may open. */
export type Turn = {
  /**
   * Whether it opens, told once none that was sent after it is under way:
   * not when one of those signed in.
   */
  comes: () => Promise<boolean>;
  /** Takes the turn: true once, however many wait for the same account. */
  take: () => boolean;
};

/** An account that no page signed in has its turn at once. */
export const turnOf = (account: string): Turn => {
  const [signIn] = line.filter((one) => one.account === account).slice(-1);
  let taken = false;
  const comes = async (): Promise<boolean> => {
    if (!signIn) return !givenUp.has(account);
    if (!line.includes(signIn)) return false;
    const later = line.slice(line.indexOf(signIn) + 1);
    if (later.length === 0) return true;
    if (later.some((one) => one.account !== undefined)) return false;
    await new Promise<void>((resolve) => {
      waiting.add(resolve);
    });
    return comes();
  };
  const take = () => {
    if (signIn ? signIn.opened : taken) return false;
    taken = true;
    if (signIn) signIn.opened = true;
    return true;
  };
  return { comes, take };
};
