// The media sessions the backend's account workers write for the service
// worker (`sw.ts`): each account's homeserver and access token.

type MediaSession = {
  /** The account the session belongs to. */
  slot: string;
  /** Its sign-in (`AccountSummary.signIn`). */
  signIn?: string;
  baseUrl: string;
  accessToken: string;
};

// Shared with the backend's web host (`backend/host-web/src/glue.js`).
const SESSION_DB_NAME = 'dirac-sw';
const SESSION_DB_VERSION = 2;
const SESSION_STORE_NAME = 'media_sessions';

function readSessions(): Promise<MediaSession[]> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(SESSION_DB_NAME, SESSION_DB_VERSION);
    open.onupgradeneeded = () => {
      const db = open.result;
      Array.from(db.objectStoreNames).forEach((name) => db.deleteObjectStore(name));
      db.createObjectStore(SESSION_STORE_NAME, { keyPath: 'slot' });
    };
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const request = db
        .transaction(SESSION_STORE_NAME, 'readonly')
        .objectStore(SESSION_STORE_NAME)
        .getAll();
      request.onsuccess = () => {
        db.close();
        resolve(request.result as MediaSession[]);
      };
      request.onerror = () => {
        db.close();
        reject(request.error);
      };
    };
  });
}

function validMediaRequest(url: string, baseUrl: string): boolean {
  const downloadUrl = new URL('/_matrix/client/v1/media/download', baseUrl);
  const thumbnailUrl = new URL('/_matrix/client/v1/media/thumbnail', baseUrl);

  return url.startsWith(downloadUrl.href) || url.startsWith(thumbnailUrl.href);
}

/**
 * The session whose token a media request to `url` goes out with: that of
 * the sign-in `signIn` of the account `slot`, which the request names, and
 * only for its own homeserver, as the store holds it now. Read anew for each
 * request, never kept: a session signed out a moment ago lends its token to
 * nothing, and no account's token goes out for another's request.
 */
export async function mediaSessionFor(
  url: string,
  slot: string | undefined,
  signIn: string | undefined
): Promise<MediaSession | undefined> {
  if (!slot || !signIn) return undefined;
  let sessions: MediaSession[];
  try {
    sessions = await readSessions();
  } catch {
    return undefined;
  }
  return sessions.find(
    (session) =>
      session.slot === slot && session.signIn === signIn && validMediaRequest(url, session.baseUrl)
  );
}
