/**
 * The addresses of the app, as the router matches them, and what their
 * queries hold. `pathUtils.ts` builds an address that one of them matches.
 */
export const ROOT_PATH = '/';

export const LOGIN_PATH = '/login/:server?/';
export type LoginPathSearchParams = {
  username?: string;
  email?: string;
  loginToken?: string;
};
export const REGISTER_PATH = '/register/:server?/';
export type RegisterPathSearchParams = {
  username?: string;
  email?: string;
  token?: string;
};
export const RESET_PASSWORD_PATH = '/reset-password/:server?/';
export type ResetPasswordPathSearchParams = {
  email?: string;
};

/** A room, and a message in it, below Home or a space. */
export const _ROOM_PATH = ':roomIdOrAlias/:eventId?/';
export type _RoomSearchParams = {
  /** Servers to join the room through, separated by commas. */
  viaServers?: string;
  thread?: string;
};
export type _SearchPathSearchParams = {
  mode?: string;
  rooms?: string;
};

export const HOME_PATH = '/home/';
/** Where something was created once: it opens the box for it over the page. */
export const HOME_CREATE_PATH = '/home/create/';
export const HOME_SEARCH_PATH = '/home/search/';
export const HOME_NOTIFICATIONS_PATH = '/home/notifications/';
export const HOME_INVITES_PATH = '/home/invites/';
export const HOME_NEW_CHAT_PATH = '/home/new-chat/';
export const HOME_ROOM_PATH = `/home/${_ROOM_PATH}`;

export const SPACE_PATH = '/:spaceIdOrAlias/';
export const SPACE_LOBBY_PATH = '/:spaceIdOrAlias/lobby/';
export const SPACE_SEARCH_PATH = '/:spaceIdOrAlias/search/';
export const SPACE_ROOM_PATH = `/:spaceIdOrAlias/${_ROOM_PATH}`;

export const EXPLORE_PATH = '/explore/';
export const EXPLORE_SERVER_PATH = '/explore/:server/';

export const CREATE_PATH = '/create/';
