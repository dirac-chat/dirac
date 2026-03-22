export type MediaSessionPayload = {
  baseUrl: string;
  accessToken: string;
};

export type SWSessionMessage =
  | { type: 'setSession'; baseUrl: string; accessToken: string }
  | { type: 'clearSession' };

export function syncSessionToSW(session?: MediaSessionPayload) {
  if (!('serviceWorker' in navigator)) return;
  if (!navigator.serviceWorker.controller) return;

  const message: SWSessionMessage = session
    ? {
        type: 'setSession',
        accessToken: session.accessToken,
        baseUrl: session.baseUrl,
      }
    : { type: 'clearSession' };

  navigator.serviceWorker.controller.postMessage(message);
}
