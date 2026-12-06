// The capabilities Dirac reads from GET /_matrix/client/v3/capabilities.
export type Capabilities = {
  'm.set_avatar_url'?: { enabled: boolean };
  'm.set_displayname'?: { enabled: boolean };
  'm.room_versions'?: {
    default: string;
    available: Record<string, 'stable' | 'unstable'>;
  };
};
