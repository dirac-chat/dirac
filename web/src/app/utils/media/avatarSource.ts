import { type MediaClient, mediaUrlMxc } from './mediaClient';

export const avatarSize = (cssPixels: number, dpr: number) =>
  [64, 128, 256, 512].find(
    (size) => size >= Math.max(1, cssPixels) * Math.min(2, Math.max(1, dpr))
  ) ?? 512;

// Compatibility adapter for existing callers that already resolved an MXC.
// Only our homeserver's Matrix paths are reversible/eligible for credentials.
export const avatarMxc = (mx: MediaClient, source?: string): string | undefined => {
  if (source?.startsWith('mxc://')) return source;
  if (!source) return undefined;
  return mediaUrlMxc(mx, source);
};

/**
 * The address of an avatar picked on this device and not uploaded yet. Every
 * other avatar comes from the homeserver's media ({@link avatarMxc}): one
 * that names another address has no picture.
 */
export const localAvatar = (source?: string): string | undefined =>
  source?.startsWith('blob:') ? source : undefined;

/**
 * The size a banner is asked for at, whole, and not cut to a square: one that
 * homeservers have ready, for every width it is shown at.
 */
export const BANNER_SIZE = { width: 800, height: 600 };
/** The widest banner that Dirac uploads. */
export const BANNER_MAX = 1500;

export const avatarSource = (
  mx: MediaClient,
  mxc: string,
  size: number,
  animated: boolean,
  authentication: boolean,
  original = false,
  banner = false
) => {
  const { width, height } = banner ? BANNER_SIZE : { width: size, height: size };
  const method = banner ? 'scale' : 'crop';
  const resolved = mx.mxcUrlToHttp(
    mxc,
    original ? undefined : width,
    original ? undefined : height,
    original ? undefined : method,
    false,
    false,
    authentication
  );
  if (!resolved) throw new Error('Invalid avatar URL');
  const url = new URL(resolved);
  if (mediaUrlMxc(mx, resolved) === undefined) throw new Error('Untrusted avatar endpoint');
  if (!original) url.searchParams.set('animated', String(animated));
  return url.href;
};
