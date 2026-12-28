import { useCallback, useState } from 'react';
import { useAccount, useCommand, useSignIn } from '../../../backend/hooks';
import { useKeptRead } from '../../hooks/useKeptRead';

type Addresses = { threepids?: { medium: string; address: string }[] };
type Pushers = { pushers?: { app_id: string; pushkey: string }[] };

/** Where the homeserver mails to, or could: the account's first address. */
type Mail = { enabled: boolean; email?: string };

const useMail = () => {
  const command = useCommand();
  const account = useAccount();
  const signIn = useSignIn();
  return useKeptRead<Mail>({
    view: [account, signIn ?? null, 'email-notifications'],
    read: async () => {
      const get = (path: string) => command('raw.request', { method: 'GET', path });
      const known = (await get('/_matrix/client/v3/account/3pid')) as Addresses | null;
      const emails = (known?.threepids ?? [])
        .filter(({ medium }) => medium === 'email')
        .map(({ address }) => address);
      // Nothing is mailed to an account without an address.
      if (emails.length === 0) return { enabled: false };
      const set = (await get('/_matrix/client/v3/pushers')) as Pushers | null;
      const pusher = set?.pushers?.find(
        ({ app_id: app, pushkey }) => app === 'm.email' && emails.includes(pushkey)
      );
      return pusher
        ? { enabled: true, email: pusher.pushkey }
        : { enabled: false, email: emails[0] };
    },
  });
};

/** Whether the homeserver mails the account about what it missed, and to where. */
export const useEmailPusher = () => {
  const command = useCommand();
  const { data: result, error, refetch: refresh } = useMail();
  // What was asked for shows until the homeserver's answer is read again.
  const [asked, setAsked] = useState<{ on: boolean; over: typeof result }>();
  const email = result?.email;

  const set = useCallback(
    async (on: boolean) => {
      if (!email) return;
      await command('raw.request', {
        method: 'POST',
        path: '/_matrix/client/v3/pushers/set',
        body: on
          ? {
              kind: 'email',
              app_id: 'm.email',
              pushkey: email,
              app_display_name: 'Email Notifications',
              device_display_name: email,
              lang: 'en',
              data: { brand: 'Dirac' },
              append: true,
            }
          : { kind: null, app_id: 'm.email', pushkey: email },
      });
      setAsked({ on, over: result });
      refresh();
    },
    [command, email, result, refresh]
  );

  return {
    known: result !== undefined,
    failed: error !== undefined,
    email,
    on: asked && asked.over === result ? asked.on : result?.enabled ?? false,
    set,
    refresh,
  };
};
