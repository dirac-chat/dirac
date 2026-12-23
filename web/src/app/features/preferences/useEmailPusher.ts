import { useCallback, useState } from 'react';
import { useCommand } from '../../../backend/hooks';
import { useEmailNotifications } from '../../hooks/useEmailNotifications';

/** Whether the homeserver mails the account about what it missed, and to where. */
export const useEmailPusher = () => {
  const command = useCommand();
  const { result, failed, refresh } = useEmailNotifications();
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
    failed,
    email,
    on: asked && asked.over === result ? asked.on : result?.enabled ?? false,
    set,
    refresh,
  };
};
