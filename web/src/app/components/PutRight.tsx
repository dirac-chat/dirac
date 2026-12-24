import { useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { putRightState } from '../state/accountSwitch';

/** Leads on to the address `to`, which names the page that is open better, in its place. */
export function PutRight({ to }: { to: string }) {
  const navigate = useNavigate();
  const location = useLocation();
  const from = useRef(location);
  from.current = location;
  useEffect(() => {
    navigate(to, { replace: true, state: putRightState(from.current) });
  }, [navigate, to]);
  return null;
}
