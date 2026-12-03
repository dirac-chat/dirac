import { useEffect, useMemo } from 'react';
import { hostFileUrl } from '../../backend/hostFile';

/**
 * An address `object` loads from while the component shows it: an object
 * URL, or for a file the app's host keeps (a shared file) the address it
 * serves it at.
 */
export const useObjectURL = (object?: Blob): string | undefined => {
  const url = useMemo(() => {
    if (object) return hostFileUrl(object) ?? URL.createObjectURL(object);
    return undefined;
  }, [object]);

  useEffect(
    () => () => {
      if (url?.startsWith('blob:')) URL.revokeObjectURL(url);
    },
    [url]
  );

  return url;
};
