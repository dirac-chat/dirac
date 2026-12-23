import { useMemo } from 'react';
import type { PackContent } from '../../../plugins/custom-emoji/types';
import {
  readCurrentAccountData,
  resetPersonalPack,
} from '../../../plugins/custom-emoji/managePack';
import { usePackClient } from '../../../hooks/usePackClient';
import { useAccount, useStreamValue } from '../../../../backend/hooks';
import { AccountDataEvent } from '../../../../types/matrix/accountData';
import { PackPlace, packKey } from './usePackEditing';

const NONE: PackContent = {};
const TYPE = AccountDataEvent.PoniesUserEmotes;

/** The account's own pack, and where it is read and written. */
export const useOwnPack = () => {
  const account = useAccount();
  const client = usePackClient();
  const told = useStreamValue('accountData', { type: TYPE }, account);
  const content = told && typeof told === 'object' ? (told as PackContent) : NONE;
  const place = useMemo<PackPlace>(
    () => ({
      read: () => readCurrentAccountData<PackContent>(client, TYPE),
      write: (next) => client.setAccountData(TYPE, next),
    }),
    [client]
  );
  return {
    key: packKey(account),
    /** False until the account has said whether there is one. */
    known: told !== undefined,
    content,
    place,
    empty: () => resetPersonalPack(client, content),
  };
};
