import { PageId, pageInfo } from './catalogue';
import type { Platform } from './platform';

const APP_NAMES: Record<Platform, string> = {
  desktop: 'Desktop App',
  android: 'Android App',
  ios: 'App',
  web: 'This Browser',
  server: 'This Browser',
};

/** What a page is called, which for the app's own depends on where it runs. */
export const pageName = (id: PageId, platform: Platform): string =>
  id === 'app' ? APP_NAMES[platform] : pageInfo(id).name;
