export type ParsedUA = {
  os: { name?: string };
  browser: { name?: string };
  device: { type?: 'mobile' | 'tablet' };
};

export type UserAgentDataHint = {
  platform?: string;
  mobile?: boolean;
  brands?: ReadonlyArray<{ brand: string }>;
};

const normalizePlatform = (platform?: string): string | undefined => {
  if (!platform) return undefined;
  if (/^mac\s?os/i.test(platform)) return 'Mac OS';
  if (/^windows/i.test(platform)) return 'Windows';
  if (/^android/i.test(platform)) return 'Android';
  if (/^ios/i.test(platform)) return 'iOS';
  if (/^chrome\s?os|chromium\s?os/i.test(platform)) return 'Chromium OS';
  if (/^linux/i.test(platform)) return 'Linux';
  return undefined;
};

const detectOs = (userAgent: string, uaData?: UserAgentDataHint): string | undefined => {
  const fromHint = normalizePlatform(uaData?.platform);
  if (fromHint) return fromHint;
  if (/Android/i.test(userAgent)) return 'Android';
  if (/iPhone|iPad|iPod/i.test(userAgent)) return 'iOS';
  if (/\bCrOS\b/.test(userAgent)) return 'Chromium OS';
  if (/Windows|Win32|Win64/i.test(userAgent)) return 'Windows';
  if (/Mac OS X|Macintosh|MacPPC|MacIntel/i.test(userAgent)) return 'Mac OS';
  if (/FreeBSD/i.test(userAgent)) return 'FreeBSD';
  if (/OpenBSD/i.test(userAgent)) return 'OpenBSD';
  if (/Linux|X11/i.test(userAgent)) return 'Linux';
  return undefined;
};

const detectBrowser = (userAgent: string, uaData?: UserAgentDataHint): string | undefined => {
  if (/Edg(?:A|iOS)?\//.test(userAgent)) return 'Edge';
  if (/OPR\/|Opera/.test(userAgent)) return 'Opera';
  if (/Vivaldi\//.test(userAgent)) return 'Vivaldi';
  if (/Brave\//.test(userAgent)) return 'Brave';
  if (/SamsungBrowser\//.test(userAgent)) return 'Samsung Internet';
  if (/FxiOS\/|Firefox\//.test(userAgent)) return 'Firefox';
  if (/CriOS\/|Chrome\//.test(userAgent)) return 'Chrome';
  if (/Chromium\//.test(userAgent)) return 'Chromium';
  if (/Safari\//.test(userAgent)) return 'Safari';
  const brands = uaData?.brands;
  if (brands) {
    if (brands.some((b) => /Microsoft Edge/i.test(b.brand))) return 'Edge';
    if (brands.some((b) => /Opera/i.test(b.brand))) return 'Opera';
    if (brands.some((b) => /Brave/i.test(b.brand))) return 'Brave';
    if (brands.some((b) => /Google Chrome/i.test(b.brand))) return 'Chrome';
    if (brands.some((b) => /Chromium/i.test(b.brand))) return 'Chromium';
  }
  return undefined;
};

const detectDeviceType = (
  userAgent: string,
  uaData?: UserAgentDataHint
): 'mobile' | 'tablet' | undefined => {
  if (/iPad|Tablet|PlayBook|Silk/i.test(userAgent)) return 'tablet';
  if (/Android/i.test(userAgent) && !/Mobile/i.test(userAgent)) return 'tablet';
  if (uaData?.mobile) return 'mobile';
  if (/Mobile|iPhone|iPod|Windows Phone|BlackBerry|IEMobile|Opera Mini/i.test(userAgent)) {
    return 'mobile';
  }
  return undefined;
};

/**
 * Safari on an iPad asks for pages made for a computer and calls itself a
 * Mac. A Mac has no touch screen as its main pointer.
 */
export const isMacThatIsAnIPad = (
  userAgent: string,
  touchPoints: number,
  fingerFirst: boolean
): boolean => /Macintosh/.test(userAgent) && touchPoints > 1 && fingerFirst;

export const parseUserAgent = (userAgent = '', uaData?: UserAgentDataHint): ParsedUA => ({
  os: { name: detectOs(userAgent, uaData) },
  browser: { name: detectBrowser(userAgent, uaData) },
  device: { type: detectDeviceType(userAgent, uaData) },
});

// The user agent string never changes for the lifetime of the page, so parse it
// lazily once and reuse the result.
let cachedUA: ParsedUA | undefined;

export const ua = (): ParsedUA => {
  if (cachedUA === undefined) {
    const nav = typeof window === 'undefined' ? undefined : window.navigator;
    const uaData = (nav as (Navigator & { userAgentData?: UserAgentDataHint }) | undefined)
      ?.userAgentData;
    const userAgent = nav?.userAgent ?? '';
    cachedUA = parseUserAgent(
      nav &&
        isMacThatIsAnIPad(
          userAgent,
          nav.maxTouchPoints,
          !!window.matchMedia?.('(pointer: coarse)').matches
        )
        ? userAgent.replace('Macintosh; Intel Mac OS X', 'iPad; CPU OS')
        : userAgent,
      uaData
    );
  }
  return cachedUA;
};

export const isMacOS = () => ua().os.name === 'Mac OS';

export const isWindows = () => ua().os.name === 'Windows';

/** What people call the system of this computer, for a sentence about it. */
export const systemName = (): string => {
  const { name } = ua().os;
  if (name === 'Mac OS') return 'macOS';
  return name === 'Windows' ? name : 'Your system';
};

export const isAndroid = () => ua().os.name === 'Android';

/** An iPhone or iPad, by what the browser or the app's webview says. */
export const isIOS = () => ua().os.name === 'iOS';

/** WebKit on an iPhone or iPad, also in Safari, where an iPad calls itself a Mac. */
export const onTouchWebKit = (): boolean =>
  isIOS() || (isMacOS() && window.navigator.maxTouchPoints > 1);

/** WebKit itself: Safari, and the desktop app on macOS and Linux. */
export const isWebKit = (userAgent = window.navigator.userAgent): boolean =>
  /AppleWebKit\//.test(userAgent) && !/Chrom(e|ium)\//.test(userAgent);

/**
 * The same on a Mac, by the system it runs on: WebKit for Linux can call
 * itself Safari on a Mac, and scrolls differently.
 */
export const isMacWebKit = (): boolean =>
  isWebKit() && window.navigator.platform.startsWith('Mac') && !onTouchWebKit();

export const isTablet = () => ua().device.type === 'tablet';

export const mobileOrTablet = (): boolean => {
  const { os, device } = ua();
  if (device.type === 'mobile' || device.type === 'tablet') return true;
  if (os.name === 'Android' || os.name === 'iOS') return true;
  return false;
};
