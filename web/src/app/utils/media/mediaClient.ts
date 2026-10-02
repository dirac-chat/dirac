/**
 * What the media loaders need to know about the account they load for. The
 * access token is absent where the service worker adds it to requests.
 */
export type MediaClient = {
  getHomeserverUrl(): string;
  getUserId(): string | null;
  getAccessToken(): string | null;
  mxcUrlToHttp(
    mxcUrl: string,
    width?: number,
    height?: number,
    resizeMethod?: string,
    allowDirectLinks?: boolean,
    allowRedirects?: boolean,
    useAuthentication?: boolean
  ): string | null;
};

/**
 * The address a piece of Matrix media loads from: a thumbnail when a size is
 * given, the original otherwise. These are the authenticated endpoints; the
 * request needs the account's token.
 */
export const mxcToHttp = (
  baseUrl: string,
  mxcUrl: string,
  width?: number,
  height?: number,
  resizeMethod?: string,
  allowRedirects?: boolean
): string | null => {
  const [, serverName, mediaId] = mxcUrl.match(/^mxc:\/\/([^/]+)\/([^/?#]+)/) ?? [];
  if (!serverName || !mediaId) return null;

  const thumbnail = width !== undefined || height !== undefined || resizeMethod !== undefined;
  const url = new URL(
    `/_matrix/client/v1/media/${thumbnail ? 'thumbnail' : 'download'}/${encodeURIComponent(
      serverName
    )}/${encodeURIComponent(mediaId)}`,
    baseUrl
  );
  if (width !== undefined) url.searchParams.set('width', String(Math.round(width)));
  if (height !== undefined) url.searchParams.set('height', String(Math.round(height)));
  if (resizeMethod !== undefined) url.searchParams.set('method', resizeMethod);
  if (allowRedirects) url.searchParams.set('allow_redirect', 'true');
  return url.href;
};

/** The media client of an account whose requests the service worker authorizes. */
export const makeMediaClient = (baseUrl: string, userId: string): MediaClient => ({
  getHomeserverUrl: () => baseUrl,
  getUserId: () => userId,
  getAccessToken: () => null,
  mxcUrlToHttp: (mxcUrl, width, height, resizeMethod, _allowDirectLinks, allowRedirects) =>
    mxcToHttp(baseUrl, mxcUrl, width, height, resizeMethod, allowRedirects),
});
