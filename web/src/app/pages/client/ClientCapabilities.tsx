import React, { ReactNode, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useAccount, useCommand } from '../../../backend/hooks';
import { CapabilitiesProvider, useAccountCapabilities } from '../../hooks/useCapabilities';
import { MediaConfig, MediaConfigProvider } from '../../hooks/useMediaConfig';

const NO_CONFIG: MediaConfig = {};

/**
 * Asks the homeserver what it supports and what it allows for media, once,
 * and hands the answers to the screens below. Until they arrive the screens
 * see no capabilities and no upload limit.
 */
export function ClientCapabilities({ children }: { children: ReactNode }) {
  const command = useCommand();
  const account = useAccount();

  const capabilities = useAccountCapabilities();

  const { data: mediaData } = useQuery({
    queryKey: [account, 'media-config'],
    queryFn: () =>
      command('raw.request', { method: 'GET', path: '/_matrix/client/v1/media/config' }),
    staleTime: Infinity,
  });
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
