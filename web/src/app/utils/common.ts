import type { IconName, IconSrc } from 'folds';

const SIZE_UNITS = ['KB', 'MB', 'GB', 'TB'];

/** A size as people read it, such as "1.5 MB". One that makes no sense is none. */
export const bytesToSize = (bytes: number): string => {
  if (!(bytes > 0 && bytes < Infinity)) return '0KB';
  let size = bytes / 1000;
  let unit = 0;
  // What would be written as 1000.0 is 1.0 of the next unit.
  while (Number(size.toFixed(1)) >= 1000 && unit < SIZE_UNITS.length - 1) {
    size /= 1000;
    unit += 1;
  }
  return `${size.toFixed(1)} ${SIZE_UNITS[unit]}`;
};

/** Whole seconds as "1:05"; a length that is not known is "-:--". */
const minutesAndSeconds = (seconds: number): string => {
  if (!(seconds >= 0 && seconds < Infinity)) return '-:--';
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
};

export const millisecondsToMinutesAndSeconds = (milliseconds: number): string =>
  minutesAndSeconds(Math.floor(milliseconds / 1000));

export const secondsToMinutesAndSeconds = (seconds: number): string =>
  minutesAndSeconds(Math.round(seconds));

/** Whole minutes, never rounded up. */
export const millisecondsToMinutes = (milliseconds: number): string =>
  String(Math.floor(milliseconds / 60_000));

/** How long to wait, in words: "a moment", "20 seconds" or "3 minutes". */
export const waitInWords = (milliseconds: number | undefined): string => {
  if (!milliseconds || !(milliseconds >= 1000)) return 'a moment';
  const [count, unit] =
    milliseconds < 60_000
      ? [String(Math.ceil(milliseconds / 1000)), 'second']
      : // To the nearest minute.
        [millisecondsToMinutes(milliseconds + 30_000), 'minute'];
  return `${count} ${unit}${count === '1' ? '' : 's'}`;
};

const MEDIA_ICONS = new Map<string, IconName>([
  ['image', 'Photo'],
  ['video', 'Vlc'],
  ['audio', 'Play'],
]);

/** The icon of a file, by the first five letters of its media type. */
export const getFileTypeIcon = (icons: Record<IconName, IconSrc>, fileType: string): IconSrc =>
  icons[MEDIA_ICONS.get(fileType.slice(0, 5).toLowerCase()) ?? 'File'];

/** A random whole number from `min` to `max`, both included. */
export const randomNumberBetween = (min: number, max: number): number =>
  min + Math.floor(Math.random() * (max - min + 1));

/** The height that goes with the width `scaledX` where `y` goes with `x`. */
export const scaleYDimension = (x: number, scaledX: number, y: number): number => (scaledX / x) * y;

const sideOr = (side: unknown, other: number): number => {
  const length = typeof side === 'string' ? Number(side) : side;
  return typeof length === 'number' && length > 0 && length < Infinity ? length : other;
};

/** Far beyond every screen. Firefox takes a height of many more digits for none. */
const MAX_HEIGHT = 10_000;

/**
 * How high a picture stands that is shown `width` wide, by the size its
 * message gives. A side that is missing or no length counts as `width`.
 */
export const shownHeight = (
  size: { w?: unknown; h?: unknown } | undefined,
  width: number
): number => {
  const height = scaleYDimension(sideOr(size?.w, width), width, sideOr(size?.h, width));
  return Math.min(Math.max(48, height), MAX_HEIGHT);
};

/** The place a `geo:` address names; undefined where it names none. */
export const parseGeoUri = (
  location: string
): { latitude: string; longitude: string } | undefined => {
  if (typeof location !== 'string' || !/^geo:/i.test(location)) return undefined;
  const [place] = location.slice('geo:'.length).split(';', 1);
  const [latitude, longitude] = place.split(',', 2);
  if (!latitude?.trim() || !longitude?.trim()) return undefined;
  return { latitude, longitude };
};

// Counted by hand: a pattern for slashes at the end of a text reads a long
// row of them in the middle again and again.
export const trimLeadingSlash = (str: string): string => {
  let start = 0;
  while (str[start] === '/') start += 1;
  return str.slice(start);
};

export const trimTrailingSlash = (str: string): string => {
  let end = str.length;
  while (str[end - 1] === '/') end -= 1;
  return str.slice(0, end);
};

/** The longest emoji are under half as many characters. */
const LETTER_LENGTH = 32;

const letters =
  typeof Intl !== 'undefined' && 'Segmenter' in Intl ? new Intl.Segmenter() : undefined;

/**
 * The first letters of a name, for an avatar without a picture. An emoji or
 * a flag is one letter, however many characters it is made of.
 */
export const nameInitials = (str: string | undefined | null, len = 1): string => {
  // One "letter" can go on without end: only so much of a name is looked at.
  const start = (str ?? '').trimStart().slice(0, len * LETTER_LENGTH);
  const parts = letters
    ? Array.from(letters.segment(start), ({ segment }) => segment)
    : Array.from(start);
  return parts.slice(0, len).join('') || '\uFFFD';
};

/** Random capital letters, to tell local things apart: no secret. */
export const randomStr = (len = 12): string =>
  Array.from({ length: len }, () => String.fromCharCode(randomNumberBetween(65, 90))).join('');

/** `name` with the first number after it that `validator` does not call taken. */
export const suffixRename = (name: string, validator: (newName: string) => boolean): string => {
  let suffix = 1;
  while (validator(`${name}${suffix}`)) suffix += 1;
  return `${name}${suffix}`;
};

export const replaceSpaceWithDash = (str: string): string => str.split(' ').join('-');

/** The words after a slash command: none where there are only blanks. */
export const splitWithSpace = (content: string): string[] =>
  /\S/.test(content) ? content.trim().split(' ') : [];
