import React, { ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getDefaultStore } from 'jotai';
import { Room } from 'matrix-js-sdk';

import { useMatrixClient } from '../../hooks/useMatrixClient';
import { useSetting } from '../../state/hooks/settings';
import { settingsAtom } from '../../state/settings';
import { safeFile } from '../../utils/mimeTypes';
import { encryptFile, TUploadContent } from '../../utils/matrix';
import {
  TUploadCompression,
  TUploadItem,
  roomUploadAtomFamily,
} from '../../state/room/roomInputDrafts';
import { UploadStatus } from '../../state/upload';
import { classifyImage } from '../../utils/media/compression/classifyImage';
import { sniffIsHeicFile } from '../../utils/media/codecs/heicCodec';
import { stripGeoMetadata } from '../../utils/media/compression/stripMetadata';
import { evaluateCompression, passesGainGate } from '../../utils/media/compression/heuristic';
import { runCompressionTrial } from '../../utils/media/compression/trial';
import { TRANSPARENT_QUANTIZE_DEFAULT_COLORS } from '../../utils/media/compression/constants';
import {
  CompressionOptions,
  ImageClassification,
  ImageCompressionSettings,
  TransparentMode,
} from '../../utils/media/compression/types';
import { ImageCompressionDialog } from './ImageCompressionDialog';

type UseImageCompressionParams = {
  room: Room;
  selectedFiles: TUploadItem[];
  selectedFilesRef: React.MutableRefObject<TUploadItem[]>;
  replaceUploadItem: (itemId: string, replace: (item: TUploadItem) => TUploadItem) => void;
};

const idleAnimatedThumbnail = () => ({ status: 'idle' as const });

const optionsFromSettings = (
  settings: ImageCompressionSettings,
  transparentMode?: TransparentMode
): CompressionOptions => ({
  preset: settings.quality,
  resolutionRedFlag: settings.resolutionRedFlag,
  transparentMode,
  quantizeColors: TRANSPARENT_QUANTIZE_DEFAULT_COLORS,
});

export const useImageCompression = ({
  room,
  selectedFiles,
  selectedFilesRef,
  replaceUploadItem,
}: UseImageCompressionParams) => {
  const mx = useMatrixClient();
  const isEncrypted = room.hasEncryptionStateEvent();
  const [settings] = useSetting(settingsAtom, 'imageCompression');
  const [, setSettings] = useSetting(settingsAtom, 'imageCompression');

  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  // Keep the items ref fresh *during render*. RoomInput also syncs it, but in a
  // later effect — our dialog/queue effects below run first on the same commit,
  // so without this they'd read stale items and never open the dialog.
  // eslint-disable-next-line no-param-reassign
  selectedFilesRef.current = selectedFiles;

  const trialStartedRef = useRef(new Set<string>());
  // Decisions that were taken before the trial finished; finalized on completion.
  const acceptOnReadyRef = useRef(new Map<string, 'compress' | 'always'>());
  // Items whose dialog was resolved by an explicit choice. The modal's
  // FocusTrap fires its close handler on unmount, which must NOT then override
  // the choice with a decline.
  const resolvedRef = useRef(new Set<string>());

  const [dialogQueue, setDialogQueue] = useState<string[]>([]);
  const [currentDialogId, setCurrentDialogId] = useState<string>();

  const findItem = useCallback(
    (id: string): TUploadItem | undefined =>
      selectedFilesRef.current.find((item) => item.id === id),
    [selectedFilesRef]
  );

  const materialize = useCallback(
    async (blob: File): Promise<{ file: TUploadContent; encInfo: TUploadItem['encInfo'] }> => {
      if (isEncrypted) {
        const enc = await encryptFile(blob);
        return { file: enc.file, encInfo: enc.encInfo };
      }
      return { file: blob, encInfo: undefined };
    },
    [isEncrypted]
  );

  const cancelUploadFor = useCallback(
    (file: TUploadContent) => {
      const store = getDefaultStore();
      const upload = store.get(roomUploadAtomFamily(file));
      if (upload.status === UploadStatus.Loading) {
        mx.cancelUpload(upload.promise);
      }
      roomUploadAtomFamily.remove(file);
    },
    [mx]
  );

  // Stage the chosen variant as the active upload (and stop holding it).
  // `explicitBlob` lets callers pass a freshly-produced compressed blob without
  // round-tripping through state (which lags a render behind the atom update).
  const activateVariant = useCallback(
    async (id: string, variant: 'original' | 'compressed', explicitBlob?: File) => {
      const item = findItem(id);
      const comp = item?.compression;
      if (!item || !comp) return;
      const blob =
        explicitBlob ?? (variant === 'compressed' ? comp.compressedBlob : comp.originalBlob);
      if (!blob) return;
      if (item.file !== comp.originalBlob || item.encInfo) {
        // a previous variant may already be uploading — cancel it
        cancelUploadFor(item.file);
      }
      const { file, encInfo } = await materialize(blob);
      replaceUploadItem(id, (it) =>
        it.compression
          ? {
              ...it,
              file,
              originalFile: blob,
              encInfo,
              compression: { ...it.compression, variant, held: false },
            }
          : it
      );
    },
    [findItem, materialize, replaceUploadItem, cancelUploadFor]
  );

  // ask-zone items wait for the dialog; auto/skip resolve as soon as possible.
  const resolveItem = useCallback(
    (id: string) => {
      const item = findItem(id);
      const comp = item?.compression;
      if (!item || !comp || !comp.held) return;
      const decision = evaluateCompression(comp.classification, settingsRef.current);
      if (decision.zone === 'skip') {
        activateVariant(id, 'original');
        return;
      }
      if (decision.zone === 'auto') {
        if (comp.status === 'ready') {
          activateVariant(id, comp.gainOk ? 'compressed' : 'original');
        } else if (comp.status === 'failed') {
          activateVariant(id, 'original');
        }
      }
      // ask → handled by the dialog queue
    },
    [findItem, activateVariant]
  );

  // Mark an item's dialog resolved and dismiss it from the queue.
  const closeDialog = useCallback((id: string) => {
    resolvedRef.current.add(id);
    setDialogQueue((q) => q.filter((qid) => qid !== id));
    setCurrentDialogId((cur) => (cur === id ? undefined : cur));
  }, []);

  type TrialOutcome = { gainOk: boolean; blob: File };
  const runTrial = useCallback(
    async (id: string, transparentMode?: TransparentMode): Promise<TrialOutcome | null> => {
      const comp = findItem(id)?.compression;
      if (!comp) return null;
      replaceUploadItem(id, (it) =>
        it.compression ? { ...it, compression: { ...it.compression, status: 'compressing' } } : it
      );
      try {
        const trial = await runCompressionTrial(
          comp.originalBlob,
          comp.classification,
          optionsFromSettings(settingsRef.current, transparentMode),
          `${id}:compress`
        );
        const gainOk = passesGainGate(comp.originalSize, trial.file.size);
        // HEIC is always toggleable (convert ⇄ send-original-as-file), even when
        // the JPEG isn't smaller than the source.
        const isHeic = comp.classification.format === 'heic';
        replaceUploadItem(id, (it) =>
          it.compression
            ? {
                ...it,
                compression: {
                  ...it.compression,
                  status: 'ready',
                  compressedBlob: trial.file,
                  compressedSize: trial.file.size,
                  action: trial.action,
                  gainOk,
                  undoable: gainOk || isHeic,
                  transparentMode,
                },
              }
            : it
        );
        return { gainOk, blob: trial.file };
      } catch (error) {
        replaceUploadItem(id, (it) =>
          it.compression
            ? {
                ...it,
                compression: {
                  ...it.compression,
                  status: 'failed',
                  gainOk: false,
                  failedReason: error instanceof Error ? error.message : 'Compression failed',
                },
              }
            : it
        );
        return null;
      }
    },
    [findItem, replaceUploadItem]
  );

  // Kick a trial once per flagged item, then resolve auto / finalize a pick that
  // was taken before the trial finished. Uses the returned blob directly so it
  // doesn't depend on the (one-render-stale) selectedFilesRef.
  useEffect(() => {
    selectedFiles.forEach((item) => {
      const comp = item.compression;
      if (!comp || comp.status !== 'pending') return;
      if (trialStartedRef.current.has(item.id)) return;
      trialStartedRef.current.add(item.id);
      const { id } = item;
      runTrial(id).then((outcome) => {
        const pending = acceptOnReadyRef.current.get(id);
        if (pending) {
          acceptOnReadyRef.current.delete(id);
          if (outcome?.gainOk) activateVariant(id, 'compressed', outcome.blob);
          else activateVariant(id, 'original');
          closeDialog(id);
          return;
        }
        // HEIC conversion: always take the JPEG on success (compatibility, not
        // size — so no gain-gate). On decode failure fall back to sending the
        // geo-stripped original as a file.
        if (comp.classification.format === 'heic') {
          if (outcome) activateVariant(id, 'compressed', outcome.blob);
          else activateVariant(id, 'original');
          return;
        }
        const decision = evaluateCompression(comp.classification, settingsRef.current);
        if (decision.zone === 'skip') {
          activateVariant(id, 'original');
        } else if (decision.zone === 'auto') {
          if (outcome?.gainOk) activateVariant(id, 'compressed', outcome.blob);
          else activateVariant(id, 'original');
        }
        // ask → wait for the dialog
      });
    });
  }, [selectedFiles, runTrial, activateVariant, closeDialog]);

  // Drive the sequential ask-dialog: pick the next item that still needs one,
  // auto-resolving any that earlier decisions have absorbed.
  useEffect(() => {
    const stillAsk = (id: string): boolean => {
      const comp = findItem(id)?.compression;
      if (!comp || !comp.held) return false;
      return evaluateCompression(comp.classification, settingsRef.current).zone === 'ask';
    };

    if (currentDialogId) {
      if (!stillAsk(currentDialogId)) {
        resolveItem(currentDialogId);
        setCurrentDialogId(undefined);
      }
      return;
    }

    const present = dialogQueue.filter((id) => findItem(id));
    const next = present.find(stillAsk);
    // Items ahead of `next` that are no longer ask were absorbed — resolve them.
    present.forEach((id) => {
      if (id !== next && !stillAsk(id)) resolveItem(id);
    });
    if (present.length !== dialogQueue.length) setDialogQueue(present);
    if (next) setCurrentDialogId(next);
  }, [dialogQueue, currentDialogId, selectedFiles, settings, findItem, resolveItem]);

  const buildItems = useCallback(
    async (files: File[]): Promise<TUploadItem[]> => {
      const items = await Promise.all(
        files.map(async (raw): Promise<TUploadItem> => {
          const file = safeFile(raw);
          const baseId = window.crypto.randomUUID();

          // HEIC/HEIF must be caught before the image-type gate: safeFile has
          // rewritten its MIME to application/octet-stream (it's not a
          // browser-safe type), so `startsWith('image')` is false. Detect by
          // bytes and always convert it to JPEG — the webview can't display
          // HEIC on most platforms. This runs regardless of the compression
          // master toggle: conversion is a compatibility fix, not compression.
          if (await sniffIsHeicFile(file)) {
            let classification: ImageClassification;
            try {
              classification = await classifyImage(file);
            } catch {
              classification = {
                category: 'lossy',
                excluded: false,
                mimeType: file.type,
                format: 'heic',
                size: file.size,
                animated: false,
                hasAlpha: false,
                hasPayloadChunk: false,
              };
            }
            // Geo-strip the original HEIC in place (reusing the EXIF scrubber),
            // so even the "send original as file" escape hatch honors the
            // unconditional location-strip rule. The conversion path drops all
            // metadata anyway via the canvas re-encode.
            const strippedOriginal = await stripGeoMetadata(file, 'heic');
            const compression: TUploadCompression = {
              classification: { ...classification, format: 'heic', category: 'lossy' },
              category: 'lossy',
              zone: 'auto',
              status: 'pending',
              held: true,
              variant: 'original',
              originalBlob: strippedOriginal,
              originalSize: strippedOriginal.size,
              undoable: false,
            };
            return {
              id: baseId,
              file: strippedOriginal,
              originalFile: strippedOriginal,
              encInfo: undefined,
              metadata: { markedAsSpoiler: false },
              animatedThumbnail: idleAnimatedThumbnail(),
              compression,
            };
          }

          // Non-image files: unchanged fast path.
          if (!file.type.startsWith('image')) {
            const { file: uploadFile, encInfo } = await materialize(file);
            return {
              id: baseId,
              file: uploadFile,
              originalFile: file,
              encInfo,
              metadata: { markedAsSpoiler: false },
              animatedThumbnail: idleAnimatedThumbnail(),
            };
          }

          let classification: ImageClassification;
          try {
            classification = await classifyImage(file);
          } catch {
            classification = {
              category: null,
              excluded: false,
              mimeType: file.type,
              format: 'unknown',
              size: file.size,
              animated: false,
              hasAlpha: false,
              hasPayloadChunk: false,
            };
          }

          // Unconditional, lossless geo-strip (every image, every zone).
          const stripped = await stripGeoMetadata(file, classification.format);

          const decision = evaluateCompression(classification, settingsRef.current);

          const catSetting =
            classification.category && settingsRef.current.categories[classification.category];
          // eslint-disable-next-line no-console
          console.info('[image-compression] decision', {
            name: file.name,
            format: classification.format,
            category: classification.category,
            excluded: classification.excluded,
            excludedReason: classification.excludedReason,
            hasAlpha: classification.hasAlpha,
            sizeMiB: +(classification.size / (1024 * 1024)).toFixed(2),
            zone: decision.zone,
            redFlag: decision.redFlag,
            enabled: settingsRef.current.enabled,
            categoryEnabled: catSetting ? catSetting.enabled : null,
            askAboveMiB: catSetting ? catSetting.askAboveMib : null,
            autoAboveMiB: catSetting ? catSetting.autoAboveMib : null,
          });

          // Skip-zone / excluded / non-category: stage the geo-stripped original
          // through the normal fast path.
          if (decision.zone === 'skip' || decision.category === null) {
            const { file: uploadFile, encInfo } = await materialize(stripped);
            return {
              id: baseId,
              file: uploadFile,
              originalFile: stripped,
              encInfo,
              metadata: { markedAsSpoiler: false },
              animatedThumbnail: idleAnimatedThumbnail(),
            };
          }

          // Ask / Auto: hold and route through the trial + (maybe) dialog.
          const compression: TUploadCompression = {
            classification,
            category: decision.category,
            zone: decision.zone === 'auto' ? 'auto' : 'ask',
            status: 'pending',
            held: true,
            variant: 'original',
            originalBlob: stripped,
            originalSize: stripped.size,
            undoable: false,
          };
          return {
            id: baseId,
            file: stripped,
            originalFile: stripped,
            encInfo: undefined,
            metadata: { markedAsSpoiler: false },
            animatedThumbnail: idleAnimatedThumbnail(),
            compression,
          };
        })
      );

      const askIds = items
        .filter((item) => item.compression?.zone === 'ask')
        .map((item) => item.id);
      if (askIds.length) setDialogQueue((q) => [...q, ...askIds]);

      return items;
    },
    [materialize]
  );

  const toggleVariant = useCallback(
    (id: string) => {
      const comp = findItem(id)?.compression;
      if (!comp || comp.held || !comp.undoable) return;
      activateVariant(id, comp.variant === 'compressed' ? 'original' : 'compressed');
    },
    [findItem, activateVariant]
  );

  // Server-max rescue: force a trial + compressed activation for an oversized
  // image that would otherwise be stuck.
  const rescue = useCallback(
    (id: string) => {
      const comp = findItem(id)?.compression;
      if (!comp) return;
      if (comp.status === 'ready' && comp.compressedBlob) {
        activateVariant(id, 'compressed');
        return;
      }
      acceptOnReadyRef.current.set(id, 'compress');
      if (comp.status === 'pending') runTrial(id);
    },
    [findItem, activateVariant, runTrial]
  );

  // --- dialog wiring ---

  const setCategoryThreshold = useCallback(
    (
      category: TUploadCompression['category'],
      patch: { askAboveMib?: number; autoAboveMib?: number | null }
    ) => {
      setSettings((prev) => ({
        ...prev,
        categories: {
          ...prev.categories,
          [category]: { ...prev.categories[category], ...patch },
        },
      }));
    },
    [setSettings]
  );

  const disableCategory = useCallback(
    (category: TUploadCompression['category']) => {
      setSettings((prev) => ({
        ...prev,
        categories: {
          ...prev.categories,
          [category]: { ...prev.categories[category], enabled: false },
        },
      }));
    },
    [setSettings]
  );

  const acceptCurrent = useCallback(
    (id: string, mode: 'compress' | 'always') => {
      const comp = findItem(id)?.compression;
      if (!comp) return;
      if (comp.status === 'ready') {
        activateVariant(id, comp.gainOk ? 'compressed' : 'original');
        closeDialog(id);
        return;
      }
      if (comp.status === 'failed') {
        activateVariant(id, 'original');
        closeDialog(id);
        return;
      }
      // still compressing — finalize when the trial completes
      acceptOnReadyRef.current.set(id, mode);
    },
    [findItem, activateVariant, closeDialog]
  );

  const declineCurrent = useCallback(
    (id: string) => {
      acceptOnReadyRef.current.delete(id);
      activateVariant(id, 'original');
      closeDialog(id);
    },
    [activateVariant, closeDialog]
  );

  // The modal's FocusTrap calls this on unmount. If the user already made an
  // explicit choice, just dismiss; otherwise (Escape / click-outside) it's a
  // decline.
  const requestCloseDialog = useCallback(
    (id: string) => {
      if (resolvedRef.current.has(id)) {
        setCurrentDialogId((cur) => (cur === id ? undefined : cur));
        return;
      }
      declineCurrent(id);
    },
    [declineCurrent]
  );

  const retrialTransparent = useCallback(
    (id: string, mode: TransparentMode) => {
      runTrial(id, mode);
    },
    [runTrial]
  );

  const dialogItem = currentDialogId ? findItem(currentDialogId) : undefined;
  const askQueueCount = useMemo(
    () =>
      dialogQueue.filter((id) => {
        const comp = findItem(id)?.compression;
        return comp?.held && comp.zone === 'ask';
      }).length,
    [dialogQueue, findItem]
  );
  const askQueueIndex = currentDialogId
    ? dialogQueue.filter((id) => findItem(id)?.compression?.held).indexOf(currentDialogId)
    : -1;

  const dialogComp = dialogItem?.compression;
  const dialog: ReactNode =
    dialogItem && dialogComp ? (
      <ImageCompressionDialog
        key={dialogItem.id}
        item={dialogItem}
        settings={settings}
        queueIndex={askQueueIndex >= 0 ? askQueueIndex : 0}
        queueTotal={Math.max(askQueueCount, 1)}
        onDisableCategory={() => {
          disableCategory(dialogComp.category);
          declineCurrent(dialogItem.id);
        }}
        onDeclineOnce={() => declineCurrent(dialogItem.id)}
        onCompressOnce={() => acceptCurrent(dialogItem.id, 'compress')}
        onAlways={(limitMib) => {
          setCategoryThreshold(dialogComp.category, { autoAboveMib: limitMib });
          acceptCurrent(dialogItem.id, 'always');
        }}
        onSetAskThreshold={(mib) => setCategoryThreshold(dialogComp.category, { askAboveMib: mib })}
        onSetAutoThreshold={(mib) =>
          setCategoryThreshold(dialogComp.category, { autoAboveMib: mib })
        }
        onChangeTransparentMode={(mode) => retrialTransparent(dialogItem.id, mode)}
        onRequestClose={() => requestCloseDialog(dialogItem.id)}
      />
    ) : null;

  return { buildItems, toggleVariant, rescue, dialog };
};
