/**
 * What the banner says when the backend found why the homeserver cannot be
 * reached (`unreachable`): a refused certificate, or cleartext refused. The
 * sync keeps trying, but trying again alone will not fix these.
 */
export const unreachableText = (message: string): string => {
  const why = message.replace(/\.$/, '');
  return `Can't connect: ${why.charAt(0).toLowerCase()}${why.slice(1)}.`;
};
