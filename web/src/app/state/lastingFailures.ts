import { isSignInRetired, onSignInsChanged } from './signIns';

/**
 * What failed of something that goes on after its page is left: told in every
 * view, also with another account open, until it is dismissed or tried again.
 * It lives outside any component, by the sign-in that asked for it, and goes
 * with that.
 */
export type LastingFailure = {
  account: string;
  signIn?: string;
  /** What failed: a later word about the same takes the place of this one. */
  key: string;
  message: string;
  retry?: () => void;
};
export type FailureOwner = Pick<LastingFailure, 'account' | 'signIn'>;

let failures: readonly LastingFailure[] = [];
const listeners = new Set<() => void>();

const keep = (next: readonly LastingFailure[]) => {
  if (next.length === failures.length && next.every((one, at) => one === failures[at])) return;
  failures = next;
  listeners.forEach((listener) => listener());
};

const isOf = (one: LastingFailure, { account, signIn }: FailureOwner): boolean =>
  one.account === account && one.signIn === signIn;

export const lastingFailures = (): readonly LastingFailure[] => failures;

export const subscribeLastingFailures = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const dropLastingFailure = (owner: FailureOwner, key: string): void =>
  keep(failures.filter((one) => !(isOf(one, owner) && one.key === key)));

/** Tells a failure, unless its sign-in has ended: nothing can be tried again for that. */
export const tellLastingFailure = (failure: LastingFailure): void => {
  if (isSignInRetired(failure.signIn)) return;
  keep([...failures.filter((one) => !(isOf(one, failure) && one.key === failure.key)), failure]);
};

/** A slot shows its account before it has read which sign-in it holds. */
const mayBeOf = (one: LastingFailure, { account, signIn }: FailureOwner): boolean =>
  one.account === account && (!one.signIn || !signIn || one.signIn === signIn);

onSignInsChanged(({ ended }) =>
  keep(failures.filter((one) => !ended.some((owner) => mayBeOf(one, owner))))
);
