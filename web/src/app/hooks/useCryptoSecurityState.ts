import { useAtomValue } from 'jotai';
import { cryptoRecoveryStatusAtom } from '../state/cryptoRecovery';

export const useCryptoSecurityState = () => useAtomValue(cryptoRecoveryStatusAtom);
