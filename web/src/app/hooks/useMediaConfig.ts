import { createContext, useContext } from 'react';

/** What the homeserver allows for media; without a limit it has named none. */
export type MediaConfig = {
  'm.upload.size'?: number;
};

const MediaConfigContext = createContext<MediaConfig | null>(null);
export const MediaConfigProvider = MediaConfigContext.Provider;

export const useMediaConfig = (): MediaConfig => {
  const mediaConfig = useContext(MediaConfigContext);
  if (!mediaConfig) throw new Error('Media config is not provided!');
  return mediaConfig;
};
