import { useCallback, useEffect, useRef, useState } from 'react';
import { useAppBackend } from '../../components/BackendLoader';
import { useAlive } from '../../hooks/useAlive';
import { leaveForSignOn } from './addAccountAttempt';
import { CanceledSignIn } from './canceledSignIn';
import { LoginError, LoginFailure } from './login/loginUtil';
import { announceSignIn, signInOver } from './pageSignIns';
import { useSending } from './useSending';

/** How long the page waits for the sign-ins it leaves behind to be signed out. */
const LEAVING_MS = 5000;
/** After this long the page did not go: the browser stopped it, or the provider never answered. */
const STAYED_MS = 10_000;

const WINDOW_NAME = 'dirac-sign-on';
const WINDOW_LOOK = 'popup,width=520,height=720';

/** Names a sign-on, so that only the tab that began it takes its token. */
const newSignOn = (): string => crypto.getRandomValues(new Uint32Array(4)).join('-');

/** Why a sign-on did not start; nothing for one that was given up. */
const reasonOf = (error: unknown): string | undefined => {
  if (error instanceof CanceledSignIn) return undefined;
  if (error instanceof LoginFailure) {
    if (error.errcode === LoginError.Cancelled || error.errcode === LoginError.Replaced) {
      return undefined;
    }
    return error.detail ?? '';
  }
  return error instanceof Error ? error.message : String(error);
};

/** A window of its own at no address yet, which has no way back to this page. */
const openWindow = (): Window | undefined => {
  const opened = window.open('about:blank', WINDOW_NAME, WINDOW_LOOK);
  if (!opened) return undefined;
  opened.opener = null;
  return opened;
};

export type SignOnAddress = (signOn: string, providerId?: string) => Promise<string | undefined>;

export type PageSignOn = {
  /** The provider whose sign-on starts now, with no ID for the homeserver's own. */
  starting: { providerId?: string } | undefined;
  /** The browser did not open the window. */
  blocked: boolean;
  /** Why the last one did not start. */
  failure: string | undefined;
  start: (providerId?: string) => void;
};

/**
 * Single sign-on begun by this page itself: it goes to the provider, or a
 * window beside it does (`popup`). `address` gives where to, or nothing if
 * the sign-on may not start any more.
 */
export const usePageSignOn = (address: SignOnAddress | undefined, popup: boolean): PageSignOn => {
  const backend = useAppBackend();
  const alive = useAlive();
  const [starting, setStarting] = useState<PageSignOn['starting']>();
  const [blocked, setBlocked] = useState(false);
  const [failure, setFailure] = useState<string>();
  const send = useSending(starting !== undefined);

  /** The window that the sign-on of this form is in. */
  const beside = useRef<Window | undefined>(undefined);
  const stayed = useRef<number | undefined>(undefined);
  const usableAgain = useCallback(() => {
    window.clearTimeout(stayed.current);
    setStarting(undefined);
  }, []);

  useEffect(
    () => () => {
      window.clearTimeout(stayed.current);
      beside.current?.close();
    },
    []
  );
  // The browser may have kept the page as it left it, and show that on Back.
  useEffect(() => {
    const onShow = (evt: PageTransitionEvent) => {
      if (evt.persisted) usableAgain();
    };
    window.addEventListener('pageshow', onShow);
    return () => window.removeEventListener('pageshow', onShow);
  }, [usableAgain]);

  /** Goes there with the page: what it sent before cannot open here any more. */
  const leave = async (ask: () => Promise<string | undefined>) => {
    // Announced first: none sent before it opens the app under it.
    const signIn = announceSignIn();
    try {
      const url = await ask();
      if (url === undefined || !alive()) return usableAgain();
      await leaveForSignOn(backend, signIn, LEAVING_MS);
      if (!alive()) return undefined;
      stayed.current = window.setTimeout(usableAgain, STAYED_MS);
      return window.location.assign(url);
    } finally {
      signInOver(signIn);
    }
  };

  /** Goes there with the window, unless its form is gone or has another by now. */
  const leaveBeside = async (ask: () => Promise<string | undefined>, opened: Window) => {
    const url = await ask();
    if (url !== undefined && alive() && beside.current === opened) opened.location.assign(url);
    else opened.close();
    usableAgain();
  };

  const start = (providerId?: string) => {
    if (!address || starting) return;
    setFailure(undefined);
    setBlocked(false);
    let opened: Window | undefined;
    if (popup) {
      // In the press itself: later the browser would refuse it.
      opened = openWindow();
      if (!opened) {
        setBlocked(true);
        return;
      }
      if (beside.current !== opened) beside.current?.close();
      beside.current = opened;
    }
    if (!send()) return;
    setStarting({ providerId });
    const ask = () => address(newSignOn(), providerId);
    (opened ? leaveBeside(ask, opened) : leave(ask)).catch((error: unknown) => {
      opened?.close();
      if (!alive()) return;
      usableAgain();
      const reason = reasonOf(error);
      if (reason !== undefined) setFailure(`The sign-in could not start. ${reason}`.trim());
    });
  };

  return { starting, blocked, failure, start };
};
