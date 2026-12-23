import { getMxIdServer } from './matrix';

/** Whether a user's account is on a server: the whole name, its port included, in any case. */
export const isOnServer = (userId: string, server: string): boolean =>
  getMxIdServer(userId)?.toLowerCase() === server.toLowerCase();
