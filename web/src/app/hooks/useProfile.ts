import { useCallback } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { BackendError } from '../../backend/client';
import { useAccount, useCommand } from '../../backend/hooks';
import { Profile, namesToDelete, namesToWrite } from '../features/places/profileBanner';
import { KeptRead, keptReadKey, useKeptRead } from './useKeptRead';

const HOUR = 60 * 60 * 1000;

const profilePath = (userId: string) => `/_matrix/client/v3/profile/${encodeURIComponent(userId)}`;
const profileView = (account: string, userId: string) => [account, 'profile', userId];

/** Asks for all of a profile; one that has nothing in it is empty. */
const useReadProfile = () => {
  const command = useCommand();
  return useCallback(
    async (userId: string): Promise<NonNullable<Profile>> => {
      try {
        const answer = await command('raw.request', { method: 'GET', path: profilePath(userId) });
        return (answer as Profile) ?? {};
      } catch (error) {
        if (error instanceof BackendError && error.errcode === 'M_NOT_FOUND') return {};
        throw error;
      }
    },
    [command]
  );
};

/**
 * What a person shows of themselves everywhere, whole, as the homeserver has
 * it: asked once an hour at most, and only for the one being looked at.
 */
export const useProfile = (userId: string, enabled = true): KeptRead<NonNullable<Profile>> => {
  const account = useAccount();
  const readProfile = useReadProfile();
  return useKeptRead({
    view: profileView(account, userId),
    read: () => readProfile(userId),
    fresh: HOUR,
    held: HOUR,
    enabled,
  });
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
