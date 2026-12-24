import { useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { putRightState } from '../state/accountSwitch';

/** Leads on to the address `to`, which names the page that is open better, in its place. */
export function PutRight({ to }: { to: string }) {
  const navigate = useNavigate();
  useEffect(() => {
    navigate(to, { replace: true, state: putRightState() });
  }, [navigate, to]);
  return null;
}
