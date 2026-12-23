import {
  isSignInRetired,
  onListedSignIns,
  onSignInsChanged,
  signInEndedOnDevice,
} from '../../state/signIns';

/*
 * What was found out about a banner the homeserver shows still, for each
 * sign-in on this device, so that its file is looked into once and never
 * again. A banner's address names its content: what is noted stays true.
 */

export type BannerNote =
  /** The file does not move either. */
  | 'still'
  /** The file moves, and is more than is loaded for a banner. */
  | 'large'
  /** The file moves, and the homeserver's own picture of it does not. */
  | 'original';

const NOTES: ReadonlySet<unknown> = new Set<BannerNote>(['still', 'large', 'original']);
/** Most banners noted for a sign-in; the oldest go first. */
const MOST = 1000;
const PREFIX = 'dirac.banners.v1:';

const read = (signIn: string): Map<string, BannerNote> => {
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(PREFIX + signIn) ?? '[]');
    if (!Array.isArray(kept)) return new Map();
    return new Map(
      kept.filter(
        (entry): entry is [string, BannerNote] =>
          Array.isArray(entry) && typeof entry[0] === 'string' && NOTES.has(entry[1])
      )
    );
  } catch {
    return new Map();
  }
};

export const bannerNote = (signIn: string | undefined, mxc: string): BannerNote | undefined =>
  signIn ? read(signIn).get(mxc) : undefined;

export const noteBanner = (signIn: string | undefined, mxc: string, note: BannerNote): void => {
  if (!signIn || isSignInRetired(signIn) || signInEndedOnDevice(signIn)) return;
  // Read again: another tab may have noted something since.
  const notes = read(signIn);
  notes.delete(mxc);
  notes.set(mxc, note);
  try {
    localStorage.setItem(PREFIX + signIn, JSON.stringify([...notes].slice(-MOST)));
  } catch {
    // Storage is full: the file is looked into again another time.
  }
};

const forget = (signIn: string) => {
  try {
    localStorage.removeItem(PREFIX + signIn);
  } catch {
    // Nothing to remove.
  }
};

// A sign-in that ended keeps nothing, also one that ended with no page open.
onSignInsChanged(({ ended }) => ended.forEach(({ signIn }) => signIn && forget(signIn)));
onListedSignIns((listed) => {
  try {
    Object.keys(localStorage)
      .filter((key) => key.startsWith(PREFIX) && !listed.has(key.slice(PREFIX.length)))
      .forEach((key) => forget(key.slice(PREFIX.length)));
  } catch {
    // Nothing to remove.
  }
});
