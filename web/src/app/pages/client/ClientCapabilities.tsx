import React, { ReactNode, useMemo } from 'react';
import { CapabilitiesProvider, useAccountCapabilities } from '../../hooks/useCapabilities';
import { MediaConfig, MediaConfigProvider } from '../../hooks/useMediaConfig';
import { useServerAnswer } from '../../hooks/useServerAnswer';

const NO_CONFIG: MediaConfig = {};

/**
 * Asks the homeserver what it supports and what it allows for media, once,
 * and hands the answers to the screens below. Until they arrive the screens
 * see no capabilities and no upload limit.
 */
export function ClientCapabilities({ children }: { children: ReactNode }) {
  const capabilities = useAccountCapabilities();
  const mediaData = useServerAnswer('media-config', '/_matrix/client/v1/media/config');
  const mediaConfig = useMemo(
    () => (mediaData && typeof mediaData === 'object' ? (mediaData as MediaConfig) : NO_CONFIG),
    [mediaData]
  );

  return (
    <CapabilitiesProvider value={capabilities}>
      <MediaConfigProvider value={mediaConfig}>{children}</MediaConfigProvider>
    </CapabilitiesProvider>
  );
}
