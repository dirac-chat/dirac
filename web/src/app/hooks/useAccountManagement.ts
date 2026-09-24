import { useMemo } from 'react';
import { useAuthMetadata } from './useAuthMetadata';

// Matrix v1.18 action names first, then the MSC4191 prototype names that older
// servers may advertise instead.
const ACTIONS = {
  profile: ['org.matrix.profile'],
  devicesList: ['org.matrix.devices_list', 'org.matrix.sessions_list', 'sessions_list'],
  deviceView: ['org.matrix.device_view', 'org.matrix.session_view', 'session_view'],
  deviceDelete: ['org.matrix.device_delete', 'org.matrix.session_end', 'session_end'],
  accountDeactivate: ['org.matrix.account_deactivate'],
  crossSigningReset: ['org.matrix.cross_signing_reset'],
};

type AccountManagementActions = Record<keyof typeof ACTIONS, string>;

export const useAccountManagementActions = (): AccountManagementActions => {
  const supported = useAuthMetadata()?.account_management_actions_supported;

  return useMemo(() => {
    const pick = ([stable, ...legacy]: string[]) =>
      (supported && !supported.includes(stable) && legacy.find((a) => supported.includes(a))) ||
      stable;
    return Object.fromEntries(
      Object.entries(ACTIONS).map(([key, names]) => [key, pick(names)])
    ) as AccountManagementActions;
  }, [supported]);
};
