/**
 * Whether a string is a Matrix server name: a DNS name, an IPv4 address or
 * a bracketed IPv6 address, with an optional port (Matrix appendix, "Server
 * name").
 */
const isIPv4 = (value: string) =>
  /^\d{1,3}(\.\d{1,3}){3}$/.test(value) && value.split('.').every((part) => Number(part) <= 255);

/** Whether a string is an IPv6 address in its text form, `::` and a trailing IPv4 part allowed. */
const isIPv6 = (value: string): boolean => {
  const halves = value.split('::');
  if (halves.length > 2) return false;
  const groups = halves.map((half) => (half === '' ? [] : half.split(':')));
  const all = groups.flat();
  const last = all[all.length - 1];
  const v4 = last !== undefined && last.includes('.');
  if (v4 && !isIPv4(last)) return false;
  const hex = v4 ? all.slice(0, -1) : all;
  if (!hex.every((group) => /^[0-9A-Fa-f]{1,4}$/.test(group))) return false;
  const count = hex.length + (v4 ? 2 : 0);
  return halves.length === 2 ? count <= 7 : count === 8;
};

export const isServerName = (value: unknown): value is string => {
  if (typeof value !== 'string' || value.length === 0 || value.length > 255 + 6) return false;
  const match = /^(\[[0-9A-Fa-f:.]{2,45}\]|[0-9A-Za-z.-]{1,255})(?::(\d{1,5}))?$/.exec(value);
  if (!match) return false;
  const [, host, port] = match;
  if (port !== undefined && (Number(port) < 1 || Number(port) > 65535)) return false;
  if (host.startsWith('[')) return isIPv6(host.slice(1, -1));
  // A DNS name has no empty label and no label that starts or ends with a
  // hyphen; a final dot, as in an absolute name, ends it without a label.
  const name = host.endsWith('.') && host.length > 1 ? host.slice(0, -1) : host;
  return name
    .split('.')
    .every((label) => label.length > 0 && label.length <= 63 && !/^-|-$/.test(label));
};
