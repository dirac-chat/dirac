import type { SettingValue } from './preferences';

/** What the user lets load without pressing for it ("Load pictures and videos automatically"). */
export type PictureLoading = SettingValue<'mediaAutoLoad'>;

/** Whether what is sent in messages loads by itself: pictures, videos, stickers, link previews. */
export const messageMediaLoads = (loading: PictureLoading, metered: boolean): boolean =>
  loading === 'always' || (loading === 'unmetered' && !metered);

/**
 * Whether the pictures the app itself is made of load by themselves: those of
 * people, rooms, spaces and roles, banners and custom emoji.
 */
export const appPicturesLoad = (loading: PictureLoading): boolean => loading !== 'nothing';
