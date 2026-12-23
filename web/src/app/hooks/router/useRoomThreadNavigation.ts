import { useCallback, useInsertionEffect, useRef } from 'react';
import { NavigateOptions, useLocation, useNavigate, useSearchParams } from 'react-router-dom';

export const useRoomThreadNavigation = () => {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const [searchParams] = useSearchParams();

  // The callbacks read the address when they are called and stay the same
  // while it changes: every message of the timeline is given them, and would
  // be drawn again when the settings open, which are part of the address.
  const address = useRef({ pathname, searchParams });
  useInsertionEffect(() => {
    address.current = { pathname, searchParams };
  }, [pathname, searchParams]);

  const replaceThread = useCallback(
    (threadRootId?: string, opts?: NavigateOptions) => {
      const next = new URLSearchParams(address.current.searchParams);
      if (threadRootId) {
        next.set('thread', threadRootId);
      } else {
        next.delete('thread');
      }

      const search = next.toString();
      navigate(
        {
          pathname: address.current.pathname,
          search: search ? `?${search}` : '',
        },
        opts
      );
    },
    [navigate]
  );

  // A thread opens at its newest replies: a message the address named in
  // the room (the one the way back from a thread leaves there, say) is
  // dropped. Event IDs start with `$`; room IDs and aliases never do.
  const openThread = useCallback(
    (threadRootId: string, opts?: NavigateOptions) => {
      const next = new URLSearchParams(address.current.searchParams);
      next.set('thread', threadRootId);
      navigate(
        {
          pathname: address.current.pathname.replace(/\/(?:%24|\$)[^/]*\/?$/, '/'),
          search: `?${next.toString()}`,
        },
        opts
      );
    },
    [navigate]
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
