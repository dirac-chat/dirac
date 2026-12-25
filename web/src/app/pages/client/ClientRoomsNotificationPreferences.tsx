import React, { ReactNode } from 'react';
import {
  RoomsNotificationPreferencesProvider,
  useRoomsNotificationPreferences,
} from '../../hooks/useRoomsNotificationPreferences';

/** Works out once, for all that is below, how each room of the account notifies. */
export function ClientRoomsNotificationPreferences({ children }: { children: ReactNode }) {
  return (
    <RoomsNotificationPreferencesProvider value={useRoomsNotificationPreferences()}>
      {children}
    </RoomsNotificationPreferencesProvider>
  );
}
