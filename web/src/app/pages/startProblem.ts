/** What the start page says when the backend does not start, and what it offers. */
export type StartProblem = {
  title?: string;
  text: string;
  /** A second paragraph. */
  more?: string;
  detail?: string;
  reload: boolean;
  update?: boolean;
  /**
   * The data no key opens may be set aside for a new sign-in, after the
   * user confirms what this says.
   */
  setAside?: string;
  /**
   * Whether trying again reloads the page: the page's own storage comes from
   * the data (`pageStorage.ts`), and only a new start opens it.
   */
  restart?: boolean;
};

/** The start problem for a start that failed for `reason`, saying `message`. */
export const startProblem = (reason: string, message: string): StartProblem => {
  switch (reason) {
    case 'otherTab':
      return {
        text: 'The app is already open in another tab. This browser can run it in one tab at a time.',
        reload: false,
      };
    case 'updated':
      // The same words and glyph as the update tile on the rail.
      return {
        title: 'Update Ready',
        text: 'Dirac was updated in another tab. Reload this tab to use the update. The open room and what you typed are kept.',
        reload: true,
        update: true,
      };
    case 'blocked':
      return {
        text: 'An older version of Dirac is open in another tab. Close or reload the other Dirac tabs, then reload this one.',
        reload: true,
      };
    case 'storage':
      return {
        text: 'Dirac cannot start in this browser window because IndexedDB storage is unavailable. Dirac needs it to keep your accounts and encryption keys. Allow site data or open a regular browser window, then try again.',
        reload: false,
      };
    case 'unsupported':
      return {
        text: 'This browser is too old to run Dirac: it cannot keep Dirac to one tab. Update the browser or use another one.',
        reload: false,
      };
    case 'storeKeyLost':
      return {
        title: 'Saved Data Cannot Be Opened',
        text: 'Dirac can’t find the key that unlocks your saved sign-ins, encryption keys and messages on this device.',
        more: 'If the key is kept in a keychain or keyring that is not running or not unlocked now, start or unlock it, then try again. Otherwise you can sign in again.',
        detail: message,
        reload: false,
        setAside:
          'Dirac will move the unreadable data to a folder next to the one shown above. Its name includes “unreadable” and the time. Nothing is deleted. You’ll be signed out on this device. Sign in again to reload rooms and messages from your server. Encrypted messages may require a key backup or another device. If you recover the original key, you can still open the saved data.',
        restart: true,
      };
    case 'secretStoreUnreachable':
      return {
        text: "Dirac cannot get the key to the data on this device from the system's keychain or keyring. Unlock it, or start it, then try again.",
        detail: message,
        reload: false,
        restart: true,
      };
    case 'storeNotConverted':
      return { text: message, reload: false, restart: true };
    case 'pageStorage':
      return {
        text: 'Dirac can’t open the settings and drafts saved for this window.',
        detail: message,
        reload: false,
        restart: true,
      };
    default:
      return { text: 'Failed to start the app.', detail: message, reload: false };
  }
};

/** A button of the start page, in the order shown. */
export type StartAction = {
  action: 'reload' | 'retry' | 'setAside';
  label: string;
  primary: boolean;
  /** What the user confirms before it runs. */
  confirm?: string;
};

/**
 * The start page's buttons. Trying again comes first and is the one to
 * press: a key that is out of reach for now comes back with it. Moving the
 * data aside asks first.
 */
export const startActions = (problem: StartProblem): StartAction[] => {
  const again: StartAction = {
    action: problem.reload || problem.restart ? 'reload' : 'retry',
    // eslint-disable-next-line no-nested-ternary
    label: problem.reload ? 'Reload' : problem.setAside ? 'Try Again' : 'Retry',
    primary: true,
  };
  if (!problem.setAside) return [again];
  return [
    again,
    { action: 'setAside', label: 'Sign In Again', primary: false, confirm: problem.setAside },
  ];
};
