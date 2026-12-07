// A login of an account this device has signed in already goes to that
// account instead (`LoggedIn.switched`); the app says so once it is there.

export type AlreadySignedIn = {
  account: string;
  /** The extra session the login made could not be signed out yet. */
  sessionLeft: boolean;
  /** The account was the open one already: nothing switched. */
  stayed?: boolean;
};

const listeners = new Set<(switched: AlreadySignedIn) => void>();

/** Hears of each login that switched to an account signed in already. */
export const onAlreadySignedIn = (listener: (switched: AlreadySignedIn) => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const tellAlreadySignedIn = (switched: AlreadySignedIn) => {
  listeners.forEach((listener) => listener(switched));
};
