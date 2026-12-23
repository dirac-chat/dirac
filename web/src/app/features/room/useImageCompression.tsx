import React, { ReactNode, useCallback, useEffect, useRef } from 'react';
import { getDefaultStore } from 'jotai';

import { useSetting } from '../../state/hooks/settings';
import { settingsAtom } from '../../state/settings';
import { safeFile } from '../../utils/mimeTypes';
import { TUploadContent } from '../../utils/matrix';
import {
  TUploadCompression,
  TUploadItem,
  roomUploadAtomFamily,
} from '../../state/room/roomInputDrafts';
import { UploadStatus } from '../../state/upload';
import { classifyImage } from '../../utils/media/compression/classifyImage';
import { sniffIsHeicFile } from '../../utils/media/codecs/heicCodec';
import { withoutPlace } from '../../utils/media/withoutPlace';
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
  selectedFiles: TUploadItem[];
  findItem: (itemId: string) => TUploadItem | undefined;
  replaceUploadItem: (itemId: string, replace: (item: TUploadItem) => TUploadItem) => void;
  removeItem: (itemId: string) => void;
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
  selectedFiles,
  findItem,
  replaceUploadItem,
  removeItem,
}: UseImageCompressionParams) => {
  const [settings] = useSetting(settingsAtom, 'imageCompression');
  const [, setSettings] = useSetting(settingsAtom, 'imageCompression');

  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  const trialStartedRef = useRef(new Set<string>());
  // Decisions made before a trial finishes are finalized when it completes.
  const acceptOnReadyRef = useRef(new Set<string>());

  const cancelUploadFor = useCallback((file: TUploadContent) => {
    const store = getDefaultStore();
    const upload = store.get(roomUploadAtomFamily(file));
    if (upload.status === UploadStatus.Loading) upload.task.cancel();
    roomUploadAtomFamily.remove(file);
  }, []);

  // Stage the chosen variant as the active upload (and stop holding it).
  const activateVariant = useCallback(
    (id: string, variant: 'original' | 'compressed') => {
      const item = findItem(id);
      const comp = item?.compression;
      if (!item || !comp) return;
      const blob = variant === 'compressed' ? comp.compressedBlob : comp.originalBlob;
      if (!blob) return;
      if (item.file !== comp.originalBlob || item.encInfo) {
        // a previous variant may already be uploading — cancel it
        cancelUploadFor(item.file);
      }
      replaceUploadItem(id, (it) =>
        it.compression
          ? {
              ...it,
              file: blob,
              originalFile: blob,
              encInfo: undefined,
              compression: { ...it.compression, variant, held: false },
            }
          : it
      );
    },
    [findItem, replaceUploadItem, cancelUploadFor]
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
      if (decision.zone === 'auto' && comp.status === 'ready') {
        activateVariant(id, comp.gainOk ? 'compressed' : 'original');
      }
      // ask, and a compression that failed → handled by the dialog queue: the
      // user is told and chooses, the original never goes in its place unasked.
    },
    [findItem, activateVariant]
  );

  const runTrial = useCallback(
    async (id: string, transparentMode?: TransparentMode) => {
      const comp = findItem(id)?.compression;
      if (!comp) return;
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
      }
    },
    [findItem, replaceUploadItem]
  );

  // The trial and its result belong to the staged item even while its
  // composer is hidden. Prompts are derived from the visible items below.
  useEffect(() => {
    selectedFiles.forEach((item) => {
      const comp = item.compression;
      if (!comp?.held) return;
      const { id } = item;
      if (comp.status !== 'pending') {
        if (comp.classification.format !== 'heic' && !acceptOnReadyRef.current.has(id)) {
          resolveItem(id);
        }
        return;
      }
      if (trialStartedRef.current.has(id)) return;
      trialStartedRef.current.add(id);
      runTrial(id).then(() => {
        trialStartedRef.current.delete(id);
        const accepted = acceptOnReadyRef.current.delete(id);
        const result = findItem(id)?.compression;
        if (!result?.held) return;
        const isHeic = result.classification.format === 'heic';
        // The dialog says it failed and asks what to do instead.
        if (result.status === 'failed' && !isHeic) return;
        if (isHeic || accepted) {
          const useCompressed =
            result.status === 'ready' && (result.classification.format === 'heic' || result.gainOk);
          activateVariant(id, useCompressed ? 'compressed' : 'original');
        } else {
          resolveItem(id);
        }
      });
    });
  }, [selectedFiles, settings, findItem, runTrial, activateVariant, resolveItem]);

  // What cannot be read (a file that is gone, a folder) gives no item in its place.
  const buildItems = useCallback(async (files: File[]): Promise<(TUploadItem | undefined)[]> => {
    const items = await Promise.allSettled(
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
          const strippedOriginal = await withoutPlace(file);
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

        // Unconditional, lossless geo-strip (every image, every zone, also one
        // that came under another type and is sent as a file).
        const stripped = await withoutPlace(file);

        // Not known as an image: fast path.
        if (!file.type.startsWith('image')) {
          return {
            id: baseId,
            file: stripped,
            originalFile: stripped,
            encInfo: undefined,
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
          return {
            id: baseId,
            file: stripped,
            originalFile: stripped,
            encInfo: undefined,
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

    return items.map((item) => (item.status === 'fulfilled' ? item.value : undefined));
  }, []);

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
      // The card says why it can't be compressed instead of offering it.
      if (comp.status === 'failed') return;
      // Still compressing after the user first said "Not now": held again,
      // the trial's end stages the compressed picture (or says it failed).
      acceptOnReadyRef.current.add(id);
      if (!comp.held) {
        replaceUploadItem(id, (it) =>
          it.compression ? { ...it, compression: { ...it.compression, held: true } } : it
        );
      }
    },
    [findItem, activateVariant, replaceUploadItem]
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
    (id: string) => {
      const comp = findItem(id)?.compression;
      if (!comp) return;
      if (comp.status === 'ready' || comp.status === 'failed') {
        activateVariant(id, comp.gainOk ? 'compressed' : 'original');
      } else {
        acceptOnReadyRef.current.add(id);
      }
    },
    [findItem, activateVariant]
  );

  const declineCurrent = useCallback(
    (id: string) => {
      acceptOnReadyRef.current.delete(id);
      activateVariant(id, 'original');
    },
    [activateVariant]
  );

  const retrialTransparent = useCallback(
    (id: string, mode: TransparentMode) => {
      runTrial(id, mode);
    },
    [runTrial]
  );

  const askQueue = selectedFiles.filter(
    ({ id, compression }) =>
      compression?.held &&
      compression.classification.format !== 'heic' &&
      (acceptOnReadyRef.current.has(id) ||
        compression.status === 'failed' ||
        evaluateCompression(compression.classification, settings).zone === 'ask')
  );
  const [dialogItem] = askQueue;

  const dialogComp = dialogItem?.compression;
  const dialog: ReactNode =
    dialogItem && dialogComp ? (
      <ImageCompressionDialog
        key={dialogItem.id}
        item={dialogItem}
        settings={settings}
        queueIndex={0}
        queueTotal={askQueue.length}
        onDisableCategory={() => {
          disableCategory(dialogComp.category);
          declineCurrent(dialogItem.id);
        }}
        onDeclineOnce={() => declineCurrent(dialogItem.id)}
        onCompressOnce={() => acceptCurrent(dialogItem.id)}
        onAlways={(limitMib) => {
          setCategoryThreshold(dialogComp.category, { autoAboveMib: limitMib });
          acceptCurrent(dialogItem.id);
        }}
        onSetAskThreshold={(mib) => setCategoryThreshold(dialogComp.category, { askAboveMib: mib })}
        onSetAutoThreshold={(mib) =>
          setCategoryThreshold(dialogComp.category, { autoAboveMib: mib })
        }
        onChangeTransparentMode={(mode) => retrialTransparent(dialogItem.id, mode)}
        onRemove={() => {
          acceptOnReadyRef.current.delete(dialogItem.id);
          removeItem(dialogItem.id);
        }}
        onRequestClose={() => declineCurrent(dialogItem.id)}
      />
    ) : null;

  return { buildItems, toggleVariant, rescue, dialog };
};
