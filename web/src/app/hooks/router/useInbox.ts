import { useMatch } from 'react-router-dom';
import { HOME_INVITES_PATH, HOME_NOTIFICATIONS_PATH } from '../../pages/paths';

export const useInboxNotificationsSelected = (): boolean =>
  useMatch({ path: HOME_NOTIFICATIONS_PATH, caseSensitive: true }) !== null;

export const useInboxInvitesSelected = (): boolean =>
  useMatch({ path: HOME_INVITES_PATH, caseSensitive: true }) !== null;
