import { useCallback } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { joinPathComponent } from '../pages/pathUtils';
import { samePath } from '../state/accountSwitch';

/**
 * Goes to an address as a link does: the one that is open already is no new
 * step, which Back would then have to go over.
 */
export const useGoTo = (): ((path: string) => void) => {
  const navigate = useNavigate();
  const here = joinPathComponent(useLocation());
  return useCallback((path) => navigate(path, { replace: samePath(path, here) }), [navigate, here]);
};
