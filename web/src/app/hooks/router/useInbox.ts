import { useMatch } from 'react-router-dom';
import { getHomeInvitesPath, getHomeNotificationsPath } from '../../pages/pathUtils';

// The Inbox is Home's notifications and invites.

export const useInboxNotificationsSelected = (): boolean => {
  const match = useMatch({
    path: getHomeNotificationsPath(),
    caseSensitive: true,
    end: false,
  });

  return !!match;
};

export const useInboxInvitesSelected = (): boolean => {
  const match = useMatch({
    path: getHomeInvitesPath(),
    caseSensitive: true,
    end: false,
  });

  return !!match;
};

/** Whether Home's notifications or invites are open. */
export const useInboxSelected = (): boolean => {
  const notifications = useInboxNotificationsSelected();
  const invites = useInboxInvitesSelected();
  return notifications || invites;
};
