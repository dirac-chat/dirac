/** Exactly a server and an ID, with nothing after them. */
const MXC = /^mxc:\/\/([^/?#]+)\/([^/?#]+)$/;

/**
 * Where the homeserver at `baseUrl` serves the picture of a sign-in provider,
 * as a small thumbnail. Undefined for an address that names no media.
 */
export const providerIconUrl = (baseUrl: string, mxc: string): string | undefined => {
  const [, server, id] = MXC.exec(mxc) ?? [];
  if (!server || !id) return undefined;
  const media = [server, id].map(encodeURIComponent).join('/');
  const thumbnail = `${baseUrl.replace(/\/+$/, '')}/_matrix/media/v3/thumbnail/${media}`;
  return `${thumbnail}?width=96&height=96&method=crop`;
};
