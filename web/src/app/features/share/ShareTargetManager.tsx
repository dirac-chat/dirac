import React, { useCallback, useEffect, useMemo, useReducer } from 'react';
import { Box, Icon, Icons, Text, config } from 'folds';
import { useStore } from 'jotai';
import { useMatrixClient } from '../../hooks/useMatrixClient';
import { useRoomNavigate } from '../../hooks/useRoomNavigate';
import { Search } from '../search/Search';
import {
  isShareTargetAvailable,
  listenShareAvailable,
  popShareQueue,
  readSharedFiles,
} from '../../utils/shareTarget';
import { PendingShare, stageShareToRoom } from './stageShare';

function SharePreview({ share }: { share: PendingShare }) {
  const imageUrls = useMemo(
    () =>
      share.files
        .filter((f) => f.type.startsWith('image/'))
        .slice(0, 4)
        .map((f) => URL.createObjectURL(f)),
    [share]
  );
  useEffect(() => () => imageUrls.forEach((url) => URL.revokeObjectURL(url)), [imageUrls]);

  const { files, text } = share;
  const headIcon = files.length > 0 ? Icons.File : Icons.Link;
  const summary =
    files.length > 0
      ? `Share ${files.length} ${files.length > 1 ? 'files' : 'file'}`
      : 'Share text';

  const nonImageNames = files.filter((f) => !f.type.startsWith('image/')).map((f) => f.name);

  return (
    <Box direction="Column" gap="200" style={{ padding: config.space.S400 }}>
      <Box alignItems="Center" gap="200">
        <Icon size="100" src={headIcon} />
        <Text size="L400">{summary}</Text>
      </Box>
      {imageUrls.length > 0 && (
        <Box gap="200" wrap="Wrap">
          {imageUrls.map((url) => (
            <img
              key={url}
              src={url}
              alt=""
              style={{
                width: 56,
                height: 56,
                objectFit: 'cover',
                borderRadius: config.radii.R300,
              }}
            />
          ))}
        </Box>
      )}
      {nonImageNames.length > 0 && (
        <Text size="T200" priority="300" truncate>
          {nonImageNames.join(', ')}
        </Text>
      )}
      {text && (
        <Text size="T200" priority="300" truncate>
          {text}
        </Text>
      )}
    </Box>
  );
}

/**
 * Android share-target handler. Drains the native share queue (cold-start +
 * warm intents), reads the shared bytes, and shows the room picker so the user
 * can drop the content into a chat's composer. No-op outside the Android shell.
 */
// Module-level pending queue, deliberately outside React state: the cold-start
// share is drained once (the native queue + launch intent are cleared on read),
// so if this component were to remount during client boot, component state would
// lose it. A module buffer survives remounts; a remounted instance re-renders
// from it.
const pendingShares: PendingShare[] = [];
const shareListeners = new Set<() => void>();
const notifyShareListeners = () => shareListeners.forEach((l) => l());
const enqueuePending = (items: PendingShare[]) => {
  if (items.length === 0) return;
  pendingShares.push(...items);
  notifyShareListeners();
};
const shiftPending = () => {
  pendingShares.shift();
  notifyShareListeners();
};

let draining = false;
const drainShares = async () => {
  if (draining) return;
  draining = true;
  try {
    const payloads = await popShareQueue();
    const pendings: PendingShare[] = [];
    for (let i = 0; i < payloads.length; i += 1) {
      const payload = payloads[i];
      // eslint-disable-next-line no-await-in-loop
      const files = await readSharedFiles(payload);
      const text = payload.text ?? undefined;
      if (files.length > 0 || text) pendings.push({ files, text });
    }
    // eslint-disable-next-line no-console
    console.log('[sharetarget] drained', payloads.length, 'payload(s) ->', pendings.length, 'pending');
    enqueuePending(pendings);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn('[sharetarget] drain failed', err);
  } finally {
    draining = false;
  }
};

export function ShareTargetManager() {
  const mx = useMatrixClient();
  const store = useStore();
  const { navigateRoom } = useRoomNavigate();
  const [, forceRender] = useReducer((c: number) => c + 1, 0);

  useEffect(() => {
    if (!isShareTargetAvailable()) return undefined;

    let disposed = false;
    let unlisten = () => undefined as void;

    shareListeners.add(forceRender);
    // Cold start: read the launch intent now that we (and the client) are ready.
    drainShares();
    // Warm path: nudged whenever a new share arrives.
    listenShareAvailable(() => drainShares()).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });

    return () => {
      disposed = true;
      shareListeners.delete(forceRender);
      unlisten();
    };
  }, []);

  const current = pendingShares[0];
  const dropCurrent = useCallback(() => shiftPending(), []);

  const handleSelectRoom = useCallback(
    async (roomId: string, isSpace: boolean) => {
      if (isSpace) return; // can't post into a space — keep the picker open
      const room = mx.getRoom(roomId);
      if (!room || !current) {
        dropCurrent();
        return;
      }
      await stageShareToRoom(store, room, current);
      navigateRoom(roomId);
      dropCurrent();
    },
    [mx, store, current, navigateRoom, dropCurrent]
  );

  if (!current) return null;

  return (
    <Search
      requestClose={dropCurrent}
      onSelectRoom={handleSelectRoom}
      placeholder="Share to room or DM…"
      header={<SharePreview share={current} />}
    />
  );
}
