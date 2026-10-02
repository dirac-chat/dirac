import { useCallback } from 'react';
import { AsyncStatus, useAsyncCallbackValue } from './useAsyncCallback';
import { useCommand } from '../../backend/hooks';

type RefreshHandler = () => void;

type ThreePids = { threepids?: { medium: string; address: string }[] };
type Pushers = { pushers?: { app_id: string; pushkey: string }[] };

type EmailNotificationResult = {
  enabled: boolean;
  email?: string;
};

export const useEmailNotifications = (): [
  EmailNotificationResult | undefined | null,
  RefreshHandler
] => {
  const command = useCommand();

  const [emailState, refresh] = useAsyncCallbackValue<EmailNotificationResult, Error>(
    useCallback(async () => {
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
    }, [command])
  );

  if (emailState.status === AsyncStatus.Success) {
    return [emailState.data, refresh];
  }

  if (emailState.status === AsyncStatus.Error) {
    return [null, refresh];
  }

  return [undefined, refresh];
};
