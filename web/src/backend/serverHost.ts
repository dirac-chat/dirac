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
 * What calls may do on a page of a Dirac server, as the server's owner set
 * it: `off`, the default; `relay`, where the call goes through the server,
 * so that the call service sees the server's address only; or `direct`,
 * where the browser connects to the call service itself, which then sees
 * the device's address. Undefined on any other page.
 */
export const serverCalls = (): 'off' | 'relay' | 'direct' | undefined => {
  if (!serverHostAvailable()) return undefined;
  const value = document.querySelector('meta[name="dirac-calls"]')?.getAttribute('content');
  return value === 'direct' || value === 'relay' ? value : 'off';
};
