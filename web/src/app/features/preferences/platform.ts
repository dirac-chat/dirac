import { createContext, useContext } from 'react';
import { sessionsKeptBy } from '../../host/ways';

/**
 * Which kind of app the settings stand in, for its page's name and for the
 * few things that only one kind has (a tray, a proxy of its own). A browser
 * tab of the desktop app is the desktop app.
 */
export type Platform = 'desktop' | 'android' | 'ios' | 'web' | 'server';

const PLATFORMS = {
  desktop: 'desktop',
  android: 'android',
  ios: 'ios',
  server: 'server',
  browser: 'web',
} satisfies Record<ReturnType<typeof sessionsKeptBy>, Platform>;

const PlatformContext = createContext<Platform | undefined>(undefined);
/** Stands in for another kind of app, for the harness pages. */
export const PlatformProvider = PlatformContext.Provider;

export const usePlatform = (): Platform =>
  useContext(PlatformContext) ?? PLATFORMS[sessionsKeptBy()];
