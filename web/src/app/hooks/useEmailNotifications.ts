import { useCallback } from 'react';
import { useKeptRead } from './useKeptRead';
import { useAccount, useCommand, useSignIn } from '../../backend/hooks';

type ThreePids = { threepids?: { medium: string; address: string }[] };
type Pushers = { pushers?: { app_id: string; pushkey: string }[] };

type EmailNotificationResult = {
  enabled: boolean;
  email?: string;
};

/**
 * Whether the account's email gets notifications. The answer stays while it
 * is read again (after the switch is flipped, say) and when a read fails.
 */
export const useEmailNotifications = () => {
  const command = useCommand();
  const account = useAccount();
  const signIn = useSignIn();
  const read = useCallback(async (): Promise<EmailNotificationResult> => {
    const get = (path: string) => command('raw.request', { method: 'GET', path });
    const tpIDs =
      ((await get('/_matrix/client/v3/account/3pid')) as ThreePids | null)?.threepids ?? [];
    const emailAddresses = tpIDs.filter((id) => id.medium === 'email').map((id) => id.address);
    if (emailAddresses.length === 0)
      return {
        enabled: false,
      };

    const pushers = ((await get('/_matrix/client/v3/pushers')) as Pushers | null)?.pushers ?? [];
    const emailPusher = pushers.find(
      (pusher) => pusher.app_id === 'm.email' && emailAddresses.includes(pusher.pushkey)
    );

    if (emailPusher?.pushkey) {
      return {
        enabled: true,
        email: emailPusher.pushkey,
      };
    }

    return {
      enabled: false,
      email: emailAddresses[0],
    };
  }, [command]);
  const { data, current, error, refetch } = useKeptRead({
    view: [account, signIn ?? null, 'email-notifications'],
    read,
  });

  return {
    result: data,
    pending: !current && !error,
    failed: !!error,
    refresh: refetch,
  };
};
