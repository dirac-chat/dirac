import { useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';

export const useSelectedThread = (): string | undefined => {
  const [searchParams] = useSearchParams();

  return useMemo(() => searchParams.get('thread') ?? undefined, [searchParams]);
};
