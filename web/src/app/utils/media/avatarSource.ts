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

export const avatarSource = (
  mx: MediaClient,
  mxc: string,
  size: number,
  animated: boolean,
  authentication: boolean,
  original = false
) => {
  const resolved = mx.mxcUrlToHttp(
    mxc,
    original ? undefined : size,
    original ? undefined : size,
    original ? undefined : 'crop',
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
