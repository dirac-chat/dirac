/** Where a Dirac server serves everything that is not the web client itself. */
export const SERVER_BASE = '/_dirac';

const hostMark = (): string | null =>
  typeof document === 'undefined'
    ? null
    : document.querySelector('meta[name="dirac-host"]')?.getAttribute('content') ?? null;

/**
 * Whether this page was served by a Dirac server (`backend/host-server`),
 * which marks the page it serves: the backend then runs on the server. A
 * browser tab of the desktop app is served the same way, by the app.
 */
export const serverHostAvailable = (): boolean => {
  const mark = hostMark();
  return mark === 'server' || mark === 'desktop';
};

/**
 * Whether this page is a browser tab of the desktop app, which runs the
 * backend, notifies and calls the shots: the tab is one more window of it.
 */
export const desktopTabHost = (): boolean => hostMark() === 'desktop';

/**
 * What calls do on a page of a Dirac server, as the server's owner set it:
 * `relay`, the default, where the call's media goes through the Dirac server,
 * so that the call's server sees the server's address only; `direct`, where
 * it goes from this device to the call's server, which then sees the
 * device's address; or `off`, no calls. Undefined on any other page, the
 * desktop app's tabs included: their calls are the app's own, as in its
 * window.
 */
export const serverCalls = (): 'off' | 'relay' | 'direct' | undefined => {
  if (hostMark() !== 'server') return undefined;
  const value = document.querySelector('meta[name="dirac-calls"]')?.getAttribute('content');
  return value === 'off' || value === 'direct' ? value : 'relay';
};
