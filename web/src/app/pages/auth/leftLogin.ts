// A login can come through after its form went: another homeserver was picked,
// or Back pressed, while its answer was on the way or its account was still
// starting. The account is signed in all the same, so the sign-in pages'
// frame, which stays, opens it.
import { useCallback, useEffect, useRef } from 'react';
import type { LoggedIn } from '../../../backend/protocol.gen';
import { useAlive } from '../../hooks/useAlive';

export type LeftLogin = Pick<LoggedIn, 'account' | 'switched'> & { sessionLeft?: boolean };

const listeners = new Set<(login: LeftLogin | undefined) => void>();

/**
 * Hears of each login that came through after its form went, and, with
 * nothing, that another was sent, which opens instead.
 */
export const onLeftLogin = (listener: (login: LeftLogin | undefined) => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** Hands over a login whose form is gone. */
export const tellLeftLogin = (login: LeftLogin): void => {
  listeners.forEach((listener) => listener(login));
};

/** Another sign-in is sent: no account left before it opens any more. */
export const dropLeftLogin = (): void => {
  listeners.forEach((listener) => listener(undefined));
};

/** Accounts whose login came through with its form still there, until that waits for them. */
const untaken = new Set<string>();

/** The form that `account` signed in by shows it now, and opens or hands it over itself. */
export const takeLogin = (account: string): void => {
  untaken.delete(account);
};

/**
 * For a form: hands over what a login of it came to, if the form is gone by
 * then, or goes before it could take it (`takeLogin`).
 */
export const useHandOver = (): ((login: LeftLogin) => boolean) => {
  const alive = useAlive();
  const last = useRef<LeftLogin>(undefined);
  useEffect(
    () => () => {
      if (last.current && untaken.delete(last.current.account)) tellLeftLogin(last.current);
    },
    []
  );
  return useCallback(
    (login) => {
      if (alive()) {
        last.current = login;
        untaken.add(login.account);
        return false;
      }
      tellLeftLogin(login);
      return true;
    },
    [alive]
  );
};
