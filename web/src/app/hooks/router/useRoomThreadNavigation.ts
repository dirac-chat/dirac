import { useCallback } from 'react';
import { NavigateOptions, useLocation, useNavigate, useSearchParams } from 'react-router-dom';

export const useRoomThreadNavigation = () => {
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams] = useSearchParams();

  const replaceThread = useCallback(
    (threadRootId?: string, opts?: NavigateOptions) => {
      const next = new URLSearchParams(searchParams);
      if (threadRootId) {
        next.set('thread', threadRootId);
      } else {
        next.delete('thread');
      }

      const search = next.toString();
      navigate(
        {
          pathname: location.pathname,
          search: search ? `?${search}` : '',
        },
        opts
      );
    },
    [navigate, location.pathname, searchParams]
  );

  const openThread = useCallback(
    (threadRootId: string, opts?: NavigateOptions) => {
      replaceThread(threadRootId, opts);
    },
    [replaceThread]
  );

  const clearThread = useCallback(
    (opts?: NavigateOptions) => {
      replaceThread(undefined, opts);
    },
    [replaceThread]
  );

  return {
    openThread,
    clearThread,
    replaceThread,
  };
};
