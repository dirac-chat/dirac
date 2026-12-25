import { createContext, useContext } from 'react';
import { useAtomValue } from 'jotai';
import type { CallPreferences, CallPreferencesAtom } from '../callPreferences';

const CallPreferencesContext = createContext<CallPreferencesAtom | undefined>(undefined);
export const CallPreferencesProvider = CallPreferencesContext.Provider;

export const useCallPreferencesAtom = (): CallPreferencesAtom => {
  const preferences = useContext(CallPreferencesContext);
  if (!preferences) throw new Error('no call preferences above this component');
  return preferences;
};

export const useCallPreferences = (): CallPreferences => useAtomValue(useCallPreferencesAtom());
