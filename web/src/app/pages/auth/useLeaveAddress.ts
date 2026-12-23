import { useEffect } from 'react';
import { useLocation, useSearchParams } from 'react-router-dom';

/**
 * For a form that a link filled in: what the link gave is the form's now, so
 * it goes from the address and from its entry in the browser's history.
 */
export const useLeaveAddress = (names: readonly string[], leave = true): void => {
  const { state } = useLocation();
  const [params, setParams] = useSearchParams();
  const given = leave && names.some((name) => params.has(name));
  useEffect(() => {
    if (!given) return;
    setParams(
      (before) => {
        const after = new URLSearchParams(before);
        names.forEach((name) => after.delete(name));
        return after;
      },
      { replace: true, state }
    );
  }, [given, names, setParams, state]);
};
