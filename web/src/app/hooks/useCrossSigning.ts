import { useAtomValue } from 'jotai';
import { AccountDataEvent, SecretAccountData } from '../../types/matrix/accountData';
import { useAccountData } from './useAccountData';
import { cryptoRecoveryStatusAtom } from '../state/cryptoRecovery';

export const useCrossSigningActive = (): boolean => {
  const cryptoRecovery = useAtomValue(cryptoRecoveryStatusAtom);
  const masterEvent = useAccountData(AccountDataEvent.CrossSigningMaster);
  const content = masterEvent?.getContent<SecretAccountData>();

  return cryptoRecovery.crossSigningPublicKeysPresent || !!content;
};
