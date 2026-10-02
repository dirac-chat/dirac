import { useMemo } from 'react';
import { useAccount, useCommand } from '../../backend/hooks';
import { JsonValue } from '../../backend/protocol.gen';
import { PackClient } from '../plugins/custom-emoji/managePack';
import { PackContent } from '../plugins/custom-emoji';
import { PackUploadClient } from '../utils/media/uploadPackMedia';
import { useUploader } from '../utils/upload';
import { useMediaClient } from './useMediaClient';

const CLIENT_API = '/_matrix/client/v3';

/**
 * Reads and writes packs for the account. Reads go to the homeserver, not to
 * what the backend has stored: a pack is compared with its current content
 * before it is changed or deleted.
 */
export const usePackClient = (): PackClient => {
  const account = useAccount();
  const command = useCommand();

  return useMemo<PackClient>(() => {
    const request = <T>(method: string, path: string): Promise<T> =>
      command('raw.request', { method, path: `${CLIENT_API}${path}` }) as Promise<T>;

    return {
      getSafeUserId: () => account,
      getStateEvent: (roomId, type, stateKey) =>
        request<PackContent>(
          'GET',
          `/rooms/${encodeURIComponent(roomId)}/state/${encodeURIComponent(
            type
          )}/${encodeURIComponent(stateKey)}`
        ),
      sendStateEvent: (roomId, type, content, stateKey) =>
        command('room.setState', { roomId, type, stateKey, content: content as JsonValue }),
      setAccountData: (type, content) =>
        command('account.setData', { type, content: content as JsonValue }),
      http: { authedRequest: request },
    };
  }, [account, command]);
};

/** Uploads the images of a pack and tells where they load from. */
export const usePackUploadClient = (): PackUploadClient => {
  const media = useMediaClient();
  const upload = useUploader();
  return useMemo(() => ({ media, upload }), [media, upload]);
};
