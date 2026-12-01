// A login of an account this device has signed in already goes to that
// account instead (`LoggedIn.switched`); the app says so once it is there.

const listeners = new Set<(account: string) => void>();

/** Hears of each login that switched to an account signed in already. */
export const onAlreadySignedIn = (listener: (account: string) => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const tellAlreadySignedIn = (account: string) => {
  listeners.forEach((listener) => listener(account));
};
