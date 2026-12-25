import type { Path } from 'react-router-dom';
import type { HashRouterConfig } from '../hooks/useClientConfig';
import { trimLeadingSlash, trimTrailingSlash } from '../utils/common';
import {
  EXPLORE_PATH,
  HOME_INVITES_PATH,
  HOME_NEW_CHAT_PATH,
  HOME_NOTIFICATIONS_PATH,
  HOME_PATH,
  HOME_SEARCH_PATH,
} from './paths';

export const joinPathComponent = ({ pathname, search, hash }: Path): string =>
  pathname + search + hash;

/** A path with a query of the parameters that have a value. */
export const withSearchParam = <T extends Record<string, string | undefined>>(
  path: string,
  params: T
): string => {
  const given = Object.entries(params).filter((entry): entry is [string, string] => !!entry[1]);
  return given.length > 0 ? `${path}?${new URLSearchParams(given).toString()}` : path;
};

export const encodeSearchParamValueArray = (values: string[]): string => values.join(',');
export const decodeSearchParamValueArray = (text: string): string[] => text.split(',');

/** The address the app is served at, up to where the paths of its router begin. */
export const getOriginBaseUrl = (hashRouter?: HashRouterConfig): string => {
  const base = `${window.location.origin}${trimTrailingSlash(import.meta.env.BASE_URL)}`;
  return hashRouter?.enabled ? `${base}/#${trimTrailingSlash(hashRouter.basename ?? '')}` : base;
};

/**
 * A path of the app, however many slashes an address has in front of it: one
 * with two would be read as the address of another host.
 */
export const pathInApp = (path: string): string => `/${path.replace(/^[\\/]+/, '')}`;

export const withOriginBaseUrl = (baseUrl: string, path: string): string =>
  `${trimTrailingSlash(baseUrl)}/${trimLeadingSlash(path)}`;

/** The address of the parts, each written so that nothing in it splits or ends it. */
const pathOf = (...parts: (string | undefined)[]): string =>
  parts.reduce<string>((path, part) => (part ? `${path}/${encodeURIComponent(part)}` : path), '');

export const getLoginPath = (server?: string): string => pathOf('login', server);
export const getRegisterPath = (server?: string): string => pathOf('register', server);
export const getResetPasswordPath = (server?: string): string => pathOf('reset-password', server);

export const getHomePath = (): string => HOME_PATH;
export const getHomeJoinPath = (): string => '/home/join/';
export const getHomeSearchPath = (): string => HOME_SEARCH_PATH;
export const getHomeNotificationsPath = (): string => HOME_NOTIFICATIONS_PATH;
export const getHomeInvitesPath = (): string => HOME_INVITES_PATH;
export const getHomeNewChatPath = (): string => HOME_NEW_CHAT_PATH;
export const getHomeRoomPath = (roomIdOrAlias: string, eventId?: string): string =>
  pathOf('home', roomIdOrAlias, eventId);

// Direct chats, notifications and invites are places in Home.
export const getDirectRoomPath = getHomeRoomPath;
export const getInboxNotificationsPath = getHomeNotificationsPath;
export const getInboxInvitesPath = getHomeInvitesPath;

export const getSpacePath = (spaceIdOrAlias: string): string => pathOf(spaceIdOrAlias);
export const getSpaceLobbyPath = (spaceIdOrAlias: string): string =>
  pathOf(spaceIdOrAlias, 'lobby');
export const getSpaceSearchPath = (spaceIdOrAlias: string): string =>
  pathOf(spaceIdOrAlias, 'search');
export const getSpaceRoomPath = (
  spaceIdOrAlias: string,
  roomIdOrAlias: string,
  eventId?: string
): string => pathOf(spaceIdOrAlias, roomIdOrAlias, eventId);

export const getExplorePath = (): string => EXPLORE_PATH;
export const getExploreFeaturedPath = (): string => '/explore/featured/';
export const getExploreServerPath = (server: string): string => pathOf('explore', server);
