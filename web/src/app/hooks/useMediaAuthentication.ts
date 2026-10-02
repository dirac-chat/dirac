/**
 * Whether media loads from the authenticated endpoints. Every homeserver
 * Dirac supports has them, so this is always true; the hook remains for the
 * callers that still pass the answer along.
 */
export const useMediaAuthentication = (): boolean => true;
