/**
 * Whether a string is a Matrix server name: a DNS name, an IPv4 address or
 * a bracketed IPv6 address, with an optional port (Matrix appendix, "Server
 * name").
 */
export const isServerName = (value: unknown): value is string => {
  if (typeof value !== 'string' || value.length === 0 || value.length > 255 + 6) return false;
  const match = /^(\[[0-9A-Fa-f:.]{2,45}\]|[0-9A-Za-z.-]{1,255})(?::(\d{1,5}))?$/.exec(value);
  if (!match) return false;
  const [, host, port] = match;
  if (port !== undefined && (Number(port) < 1 || Number(port) > 65535)) return false;
  if (host.startsWith('[')) return host.includes(':');
  // A DNS name has no empty label and no label that starts or ends with a hyphen.
  return host
    .split('.')
    .every((label) => label.length > 0 && label.length <= 63 && !/^-|-$/.test(label));
};
