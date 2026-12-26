import { useCallback } from 'react';
import { NavigateOptions, useLocation, useNavigate } from 'react-router-dom';
import { joinPathComponent } from '../pages/pathUtils';
import { samePath } from '../state/accountSwitch';

/**
 * Goes to an address as a link does: the one that is open already is no new
 * step, which Back would then have to go over.
 */
export const useGoTo = (): ((path: string, options?: NavigateOptions) => void) => {
  const navigate = useNavigate();
  const here = joinPathComponent(useLocation());
  return useCallback(
    (path, options) => navigate(path, { replace: samePath(path, here), ...options }),
    [navigate, here]
  );
};
