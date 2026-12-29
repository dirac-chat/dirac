import { useCallback, useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { BackendError } from '../../backend/client';
import { useAccount, useCommand } from '../../backend/hooks';
import { Profile, bannerOf, namesToDelete, namesToWrite } from '../features/places/profileBanner';
import { getMxIdServer } from '../utils/matrix';
import { KeptRead, keptReadKey, latestOfView, useKeptRead } from './useKeptRead';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
/**
 * How long a profile is not asked for again. One without a banner may have one
 * soon, or is no answer at all ({@link useReadProfile}): it is asked for again
 * when it is next looked at, but not at every opening of a card.
 */
export const profileFresh = (profile: NonNullable<Profile>): number =>
  bannerOf(profile) === undefined ? 2 * MINUTE : HOUR;

/** In place of the profile of someone whose homeserver may not have been reached. */
const UNANSWERED: NonNullable<Profile> = {};
/** After this long a view that is still open asks for it once more. */
const AGAIN_MS = 15 * 1000;

const profilePath = (userId: string) => `/_matrix/client/v3/profile/${encodeURIComponent(userId)}`;
const profileView = (account: string, userId: string) => [account, 'profile', userId];

/**
 * Asks for all of a profile; one that has nothing in it is empty. Homeservers
 * also say of someone on another one that there is nobody by that name when
 * they could not reach it, so that does not take away what is known already.
 */
const useReadProfile = () => {
  const account = useAccount();
  const command = useCommand();
  const queries = useQueryClient();
  return useCallback(
    async (userId: string): Promise<NonNullable<Profile>> => {
      try {
        const answer = await command('raw.request', { method: 'GET', path: profilePath(userId) });
        return (answer as Profile) ?? {};
      } catch (error) {
        if (!(error instanceof BackendError) || error.errcode !== 'M_NOT_FOUND') throw error;
        if (getMxIdServer(userId) === getMxIdServer(account)) return {};
        return (
          latestOfView<NonNullable<Profile>>(queries, profileView(account, userId)) ?? UNANSWERED
        );
      }
    },
    [account, command, queries]
  );
};

/**
 * What a person shows of themselves everywhere, whole, as the homeserver has
 * it: asked seldom ({@link profileFresh}), and only for the one being looked at.
 */
export const useProfile = (userId: string, enabled = true): KeptRead<NonNullable<Profile>> => {
  const account = useAccount();
  const queries = useQueryClient();
  const readProfile = useReadProfile();
  const kept = useKeptRead({
    view: profileView(account, userId),
    read: () => readProfile(userId),
    fresh: profileFresh,
    held: HOUR,
    enabled,
  });
  const askedAgain = useRef(false);
  const unanswered = enabled && kept.data === UNANSWERED;
  useEffect(() => {
    if (!unanswered || askedAgain.current) return undefined;
    const timer = setTimeout(() => {
      askedAgain.current = true;
      queries.refetchQueries({
        queryKey: keptReadKey(profileView(account, userId), undefined),
        exact: true,
      });
    }, AGAIN_MS);
    return () => clearTimeout(timer);
  }, [unanswered, queries, account, userId]);
  return kept;
};

/**
 * Asks for the account's own profile now: its name and picture show in the
 * account's summary, and `useProfile` has all of it without asking itself.
 */
export const useRefreshProfile = (): (() => Promise<void>) => {
  const account = useAccount();
  const command = useCommand();
  const queries = useQueryClient();
  return useCallback(async () => {
    const key = keptReadKey(profileView(account, account), undefined);
    const known = () => queries.getQueryState(key)?.dataUpdateCount ?? 0;
    const before = known();
    const answer = await command('profile.refresh', {});
    // Changed here meanwhile, the answer is older than what shows.
    if (known() === before) queries.setQueryData(key, (answer as Profile) ?? {});
  }, [account, command, queries]);
};

const refusal = (error: unknown): unknown => {
  const code = error instanceof BackendError ? error.errcode : undefined;
  if (code === 'M_FORBIDDEN') return new Error('Your homeserver does not let you change it.');
  if (code === 'M_PROFILE_TOO_LARGE') {
    return new Error('Your profile has reached your homeserver’s size limit.');
  }
  return error;
};

/** Sets the account's own banner by its `mxc:` address, or takes it away. */
export const useSetBanner = (): ((banner?: string) => Promise<void>) => {
  const account = useAccount();
  const command = useCommand();
  const queries = useQueryClient();
  const readProfile = useReadProfile();
  return useCallback(
    async (banner) => {
      // As it is now: another app may have set the banner under its other name.
      const next: Record<string, unknown> = { ...(await readProfile(account)) };
      const names = banner ? namesToWrite(next) : namesToDelete(next);
      const set = async (name: string) => {
        const path = `${profilePath(account)}/${encodeURIComponent(name)}`;
        await command(
          'raw.request',
          banner ? { method: 'PUT', path, body: { [name]: banner } } : { method: 'DELETE', path }
        );
        if (banner) next[name] = banner;
        else delete next[name];
      };
      try {
        await names.reduce((before, name) => before.then(() => set(name)), Promise.resolve());
      } catch (error) {
        throw refusal(error);
      } finally {
        queries.setQueryData(keptReadKey(profileView(account, account), undefined), next);
      }
    },
    [account, command, queries, readProfile]
  );
};
