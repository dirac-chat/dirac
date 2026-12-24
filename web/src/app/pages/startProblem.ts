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
        text: 'The data Dirac keeps on this device (your sign-ins, encryption keys and messages) is encrypted, and the key to it is not available. Dirac cannot open it without that key.',
        more: 'If the key is kept in a keychain or keyring that is not running or not unlocked now, start or unlock it, then try again. Otherwise you can sign in again.',
        detail: message,
        reload: false,
        setAside:
          'Dirac moves the data it cannot open into a new folder beside its data folder (named in the details above), with "unreadable" and the time in its name, and deletes nothing. Your sign-ins on this device end: you sign in again, your rooms and messages come back from the server, and encrypted messages come back from key backup or another of your devices. If the key turns up later, the moved folder can still be opened with it.',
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
        text: 'Dirac cannot open what it keeps for this window on this device (your settings and drafts).',
        detail: message,
        reload: false,
        restart: true,
      };
    case 'notLoaded':
      return {
        text: "Part of Dirac couldn't be loaded. Check your connection and try again.",
        reload: false,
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
