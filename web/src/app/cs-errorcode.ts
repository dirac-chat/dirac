/** The errors of the client-server API the app tells apart. */
export enum ErrorCode {
  M_FORBIDDEN = 'M_FORBIDDEN',
  M_NOT_FOUND = 'M_NOT_FOUND',
  M_LIMIT_EXCEEDED = 'M_LIMIT_EXCEEDED',
  M_UNRECOGNIZED = 'M_UNRECOGNIZED',
  M_USER_DEACTIVATED = 'M_USER_DEACTIVATED',
  /** The address asked for a new room is another room's. */
  M_ROOM_IN_USE = 'M_ROOM_IN_USE',

  // Signing up and changing a password
  M_USER_IN_USE = 'M_USER_IN_USE',
  M_INVALID_USERNAME = 'M_INVALID_USERNAME',
  M_EXCLUSIVE = 'M_EXCLUSIVE',
  M_WEAK_PASSWORD = 'M_WEAK_PASSWORD',
  M_PASSWORD_TOO_SHORT = 'M_PASSWORD_TOO_SHORT',
}
