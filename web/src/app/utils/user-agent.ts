import { UAParser } from 'ua-parser-js';

type ParsedUA = ReturnType<typeof UAParser>;

// UAParser runs a full regex pass on every call, and callers invoke these
// helpers during render. The user agent string never changes for the lifetime
// of the page, so parse it lazily once and reuse the result.
let cachedUA: ParsedUA | undefined;

export const ua = (): ParsedUA => {
  if (cachedUA === undefined) {
    cachedUA = UAParser(typeof window === 'undefined' ? undefined : window.navigator.userAgent);
  }
  return cachedUA;
};

export const isMacOS = () => ua().os.name === 'Mac OS';

/** What people call the system of this computer, for a sentence about it. */
export const systemName = (): string => {
  const { name } = ua().os;
  if (name === 'Mac OS') return 'macOS';
  return name === 'Windows' ? name : 'Your system';
};

export const isAndroid = () => ua().os.name === 'Android';

export const mobileOrTablet = (): boolean => {
  const { os, device } = ua();
  if (device.type === 'mobile' || device.type === 'tablet') return true;
  if (os.name === 'Android' || os.name === 'iOS') return true;
  return false;
};
