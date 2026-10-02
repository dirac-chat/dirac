import React, { ReactNode, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { Capabilities } from 'matrix-js-sdk';
import { useAccount, useCommand } from '../../../backend/hooks';
import { CapabilitiesProvider } from '../../hooks/useCapabilities';

const NONE: Capabilities = {};

/**
 * Asks the homeserver what it supports, once, and hands the answer to the
 * screens below. Until it arrives they see no capabilities.
 */
export function ClientCapabilities({ children }: { children: ReactNode }) {
  const command = useCommand();
  const account = useAccount();

  const { data } = useQuery({
    queryKey: [account, 'capabilities'],
    queryFn: () =>
      command('raw.request', { method: 'GET', path: '/_matrix/client/v3/capabilities' }),
    staleTime: Infinity,
  });
  const capabilities = useMemo(
    () => (data as { capabilities?: Capabilities } | null | undefined)?.capabilities ?? NONE,
    [data]
  );

  return <CapabilitiesProvider value={capabilities}>{children}</CapabilitiesProvider>;
}
