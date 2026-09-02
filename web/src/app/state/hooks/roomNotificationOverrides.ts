import { createContext, useContext } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { RoomNotificationOverrides } from '../../notifications/types';
import {
  RoomNotificationOverridesAction,
  RoomNotificationOverridesAtom,
} from '../roomNotificationOverrides';

const RoomNotificationOverridesAtomContext = createContext<RoomNotificationOverridesAtom | null>(
  null
);
export const RoomNotificationOverridesProvider = RoomNotificationOverridesAtomContext.Provider;

export const useRoomNotificationOverridesAtom = (): RoomNotificationOverridesAtom => {
  const anAtom = useContext(RoomNotificationOverridesAtomContext);

  if (!anAtom) {
    throw new Error('RoomNotificationOverridesAtom is not provided!');
  }

  return anAtom;
};

/**
 * The whole per-account overrides map. Changes identity only when an override
 * actually changes, so it is safe to feed straight into a `useMemo` dep list.
 */
export const useRoomNotificationOverrides = (): RoomNotificationOverrides =>
  useAtomValue(useRoomNotificationOverridesAtom());

export const useSetRoomNotificationOverrides = (): ((
  action: RoomNotificationOverridesAction
) => void) => useSetAtom(useRoomNotificationOverridesAtom());
