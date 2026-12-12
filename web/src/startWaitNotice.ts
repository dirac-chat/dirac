/**
 * The desktop app opens the data on the device before the app's page loads
 * (`boot.ts`), which waits on the system's keychain or keyring: the first
 * time, or once it is locked, the system asks the user to unlock it. A
 * window that stays blank meanwhile says nothing; this says why it waits.
 */

/** How long the start may wait before the window says why. */
export const NOTICE_AFTER_MS = 1_000;

export const NOTICE_TEXT =
  'Opening the data on this device. The first start after an update can take a minute or more. If your system asks to unlock its keychain or keyring, Dirac waits for that.';

/**
 * Calls `show` once `NOTICE_AFTER_MS` have passed, unless the returned
 * function, called when the wait ends, comes first; it calls `hide` if
 * `show` was called.
 */
export const noticeAfter = (show: () => void, hide: () => void): (() => void) => {
  let shown = false;
  const timer = setTimeout(() => {
    shown = true;
    show();
  }, NOTICE_AFTER_MS);
  return () => {
    clearTimeout(timer);
    if (shown) hide();
  };
};

/** The notice, as a plain element: nothing of the app has loaded yet. */
export const showStartWaitNotice = (): (() => void) => {
  let notice: HTMLElement | undefined;
  return noticeAfter(
    () => {
      notice = document.createElement('p');
      notice.textContent = NOTICE_TEXT;
      notice.setAttribute('role', 'status');
      notice.dataset.testid = 'start-wait-notice';
      Object.assign(notice.style, {
        position: 'fixed',
        inset: '0',
        margin: 'auto',
        height: 'fit-content',
        maxWidth: '28rem',
        padding: '0 1rem',
        textAlign: 'center',
        font: '15px/1.5 system-ui, sans-serif',
        opacity: '0.8',
      });
      document.body.appendChild(notice);
    },
    () => notice?.remove()
  );
};
