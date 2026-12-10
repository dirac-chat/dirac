/** Where a Dirac server serves everything that is not the web client itself. */
export const SERVER_BASE = '/_dirac';

/**
 * Whether this page was served by a Dirac server (`backend/host-server`),
 * which marks the page it serves: the backend then runs on the server.
 */
export const serverHostAvailable = (): boolean =>
  typeof document !== 'undefined' &&
  document.querySelector('meta[name="dirac-host"][content="server"]') !== null;
