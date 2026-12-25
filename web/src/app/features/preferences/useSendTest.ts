import { useCallback } from 'react';
import { sendTestNotification } from '../../utils/nativeNotifications';
import { useAct } from './useAct';

/** Has the app show a notification that says notifications work. */
export const useSendTest = () => {
  const sending = useAct();
  const { run } = sending;
  return { sending, send: useCallback(() => run(sendTestNotification), [run]) };
};
