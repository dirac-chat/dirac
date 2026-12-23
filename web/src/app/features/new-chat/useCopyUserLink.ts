import { useCallback } from 'react';
import { useAccount } from '../../../backend/hooks';
import { useTimeoutToggle } from '../../hooks/useTimeoutToggle';
import { getMatrixToUser } from '../../plugins/matrix-to';
import { copyToClipboard } from '../../utils/dom';

/** Copies the link to one's own profile; says for a moment that it did. */
export const useCopyUserLink = (): [boolean, () => void] => {
  const own = useAccount();
  const [copied, say] = useTimeoutToggle(2000);
  const copy = useCallback(async () => {
    if (await copyToClipboard(getMatrixToUser(own))) say();
  }, [own, say]);
  return [copied, copy];
};
