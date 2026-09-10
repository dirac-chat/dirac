import type { MatrixClient } from 'matrix-js-sdk';

export const avatarSize = (cssPixels: number, dpr: number) =>
  [64, 128, 256, 512].find(
    (size) => size >= Math.max(1, cssPixels) * Math.min(2, Math.max(1, dpr))
  ) ?? 512;

// Compatibility adapter for existing callers that already resolved an MXC.
// Only our homeserver's Matrix paths are reversible/eligible for credentials.
export const avatarMxc = (mx: MatrixClient, source?: string): string | undefined => {
  if (source?.startsWith('mxc://')) return source;
  if (!source) return undefined;
  try {
    const url = new URL(source);
    if (url.origin !== new URL(mx.getHomeserverUrl()).origin) return undefined;
    const match = url.pathname.match(
      /\/_matrix\/(?:client\/v1\/media|media\/v[13])\/(?:thumbnail|download)\/([^/]+)\/([^/]+)(?:\/[^/]*)?$/
    );
    return match
      ? `mxc://${decodeURIComponent(match[1])}/${decodeURIComponent(match[2])}`
      : undefined;
  } catch {
    return undefined;
  }
};

export const avatarSource = (
  mx: MatrixClient,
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
  if (
    url.origin !== new URL(mx.getHomeserverUrl()).origin ||
    !/\/_matrix\/(?:client\/v1\/media|media\/v[13])\/(?:thumbnail|download)\//.test(url.pathname)
  )
    throw new Error('Untrusted avatar endpoint');
  if (!original) url.searchParams.set('animated', String(animated));
  return url.href;
};
