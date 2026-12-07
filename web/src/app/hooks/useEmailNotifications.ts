import { useCallback, useEffect, useState } from 'react';
import { AsyncState, AsyncStatus, useAsync } from './useAsyncCallback';
import { useCommand } from '../../backend/hooks';

type ThreePids = { threepids?: { medium: string; address: string }[] };
type Pushers = { pushers?: { app_id: string; pushkey: string }[] };

type EmailNotificationResult = {
  enabled: boolean;
  email?: string;
};

export const useEmailNotifications = () => {
  const command = useCommand();
  const [last, setLast] = useState<{
    command: typeof command;
    result?: EmailNotificationResult;
    status: AsyncStatus;
  }>();

  const refresh = useAsync(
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
    }, [command]),
    useCallback(
      (state: AsyncState<EmailNotificationResult, unknown>) => {
        setLast((previous) => {
          const known = previous?.command === command ? previous.result : undefined;
          return {
            command,
            status: state.status,
            result: state.status === AsyncStatus.Success ? state.data : known,
          };
        });
      },
      [command]
    )
  );

  useEffect(() => {
    refresh().catch(() => undefined);
  }, [refresh]);

  const read = last?.command === command ? last : undefined;
  return {
    result: read?.result,
    pending: !read || read.status === AsyncStatus.Loading,
    failed: read?.status === AsyncStatus.Error,
    refresh,
  };
};
