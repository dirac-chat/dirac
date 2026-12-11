/** Where a Dirac server serves everything that is not the web client itself. */
export const SERVER_BASE = '/_dirac';

/**
 * Whether this page was served by a Dirac server (`backend/host-server`),
 * which marks the page it serves: the backend then runs on the server.
 */
export const serverHostAvailable = (): boolean =>
  typeof document !== 'undefined' &&
  document.querySelector('meta[name="dirac-host"][content="server"]') !== null;

/**
 * What calls do on a page of a Dirac server, as the server's owner set it:
 * `direct`, the default, where the call's media goes from this device to the
 * call's server, which then sees the device's address; `relay`, where it goes
 * through the Dirac server, so that the call's server sees the server's
 * address only; or `off`, no calls. Undefined on any other page.
 */
export const serverCalls = (): 'off' | 'relay' | 'direct' | undefined => {
  if (!serverHostAvailable()) return undefined;
  const value = document.querySelector('meta[name="dirac-calls"]')?.getAttribute('content');
  return value === 'off' || value === 'relay' ? value : 'direct';
};
