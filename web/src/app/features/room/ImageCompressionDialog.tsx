import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Box, Button, Chip, Icon, Icons, Input, Line, Spinner, Text, color, config } from 'folds';

import { DrawerOrModal } from '../../components/drawer/DrawerOrModal';
import { FilePreviewTile } from '../../components/file-preview/FilePreviewTile';
import { bytesToSize } from '../../utils/common';
import { useMediaConfig } from '../../hooks/useMediaConfig';
import { getFileName } from '../../utils/fileName';
import { TUploadItem } from '../../state/room/roomInputDrafts';
import { autoLimitSeedMib } from '../../utils/media/compression/heuristic';
import { PAYLOAD_KEYWORD_LABEL } from '../../utils/media/compression/pngChunks';
import {
  ANIMATED_COMPRESS_MAX_LONG_EDGE,
  JPEG_DOWNSCALE_LONG_EDGE,
  MIB,
  QUALITY_PRESETS,
  TRANSPARENT_TARGET_LONG_EDGE,
} from '../../utils/media/compression/constants';
import {
  CATEGORY_DISPLAY_NAME,
  CompressionAction,
  CompressionCategory,
  CompressionQualityPreset,
  ImageClassification,
  ImageCompressionSettings,
  TransparentMode,
} from '../../utils/media/compression/types';

// What WILL be done, derived from classification + settings, so the breakdown
// can show immediately — before the trial finishes. The actual result
// (comp.action) replaces it once ready.
const derivePlannedAction = (
  classification: ImageClassification,
  category: CompressionCategory,
  preset: CompressionQualityPreset,
  transparentMode: TransparentMode
): CompressionAction => {
  let longCap = JPEG_DOWNSCALE_LONG_EDGE;
  if (category === 'animated') longCap = ANIMATED_COMPRESS_MAX_LONG_EDGE;
  else if (category === 'transparent') longCap = TRANSPARENT_TARGET_LONG_EDGE;

  const { width, height } = classification;
  let resizedFrom: CompressionAction['resizedFrom'];
  let resizedTo: CompressionAction['resizedTo'];
  if (width && height && Math.max(width, height) > longCap) {
    const scale = longCap / Math.max(width, height);
    resizedFrom = { width, height };
    resizedTo = { width: Math.round(width * scale), height: Math.round(height * scale) };
  }

  const action: CompressionAction = {
    category,
    formatFrom: classification.format,
    formatTo: 'jpeg',
    resizedFrom,
    resizedTo,
  };
  if (category === 'animated') {
    action.formatTo = 'webp';
    action.webpQuality = QUALITY_PRESETS[preset].animatedWebp;
  } else if (category === 'transparent') {
    action.formatTo = transparentMode === 'webp' ? 'webp' : 'png';
  } else if (category === 'lossy') {
    action.jpegQuality = QUALITY_PRESETS[preset].lossyJpeg;
  } else {
    action.jpegQuality = QUALITY_PRESETS[preset].losslessJpeg;
  }
  // Payload PNGs always stay PNG so their text chunks can be carried over.
  if (classification.preserveMetadata) {
    action.formatTo = 'png';
    action.preservedMetadata = classification.payloadKeywords ?? [];
  }
  return action;
};

type ImageCompressionDialogProps = {
  item: TUploadItem;
  settings: ImageCompressionSettings;
  queueIndex: number;
  queueTotal: number;
  onDisableCategory: () => void;
  onDeclineOnce: () => void;
  onCompressOnce: () => void;
  onAlways: (limitMib: number) => void;
  onSetAskThreshold: (mib: number) => void;
  onSetAutoThreshold: (mib: number) => void;
  onChangeTransparentMode: (mode: TransparentMode) => void;
  onRemove: () => void;
  onRequestClose: () => void;
};

const TRANSPARENT_MODE_LABEL: Record<TransparentMode, string> = {
  png: 'Downscale (lossless PNG)',
  quantize: 'Shrink more (reduce colors)',
  webp: 'Smallest (lossy WebP)',
};

const formatDimensions = (w?: number, h?: number) => (w && h ? `${w}×${h}` : '?');

export function ImageCompressionDialog({
  item,
  settings,
  queueIndex,
  queueTotal,
  onDisableCategory,
  onDeclineOnce,
  onCompressOnce,
  onAlways,
  onSetAskThreshold,
  onSetAutoThreshold,
  onChangeTransparentMode,
  onRemove,
  onRequestClose,
}: ImageCompressionDialogProps) {
  const id = useId();
  const mediaConfig = useMediaConfig();
  const allowSize = mediaConfig['m.upload.size'] || Infinity;
  const comp = item.compression!;
  const { category } = comp;
  const typeLabel = CATEGORY_DISPLAY_NAME[category];

  // Payload PNGs keep their format and carry their text chunks across.
  const preserve = comp.classification.preserveMetadata === true;
  const preservedLabels = useMemo(() => {
    if (!preserve) return [] as string[];
    const kws = comp.classification.payloadKeywords ?? [];
    return Array.from(new Set(kws.map((k) => PAYLOAD_KEYWORD_LABEL[k] ?? 'embedded data')));
  }, [preserve, comp.classification]);

  const sizeMib = comp.originalSize / MIB;
  const seedMib = useMemo(() => autoLimitSeedMib(category, comp.originalSize), [category, comp]);
  const catSetting = settings.categories[category];

  const [showAdvanced, setShowAdvanced] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [autoLimit, setAutoLimit] = useState<number>(seedMib);
  const [autoEdited, setAutoEdited] = useState(false);
  const [askThreshold, setAskThreshold] = useState<number>(catSetting.askAboveMib);
  const [transparentMode, setTransparentMode] = useState<TransparentMode>(
    comp.transparentMode ?? 'png'
  );

  const working = comp.status === 'pending' || comp.status === 'compressing';
  const ready = comp.status === 'ready';
  const failed = comp.status === 'failed';
  const optimized = ready && !comp.gainOk;
  // Same comparison as the upload card's size error.
  const overLimit = comp.originalSize > allowSize;

  // Enter takes the first answer, so that a pasted picture needs no mouse. A
  // failure changes the answers, and the first of them has the focus again.
  const firstAnswerRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    firstAnswerRef.current?.focus();
  }, [failed]);

  // Show the planned transformation right away; swap in the real result (which
  // may differ slightly, e.g. exact resized dims) once the trial finishes.
  const plannedAction = useMemo(
    () => derivePlannedAction(comp.classification, category, settings.quality, transparentMode),
    [comp.classification, category, settings.quality, transparentMode]
  );
  const displayAction = comp.action ?? plannedAction;
  const breakdownRows = [
    Boolean(displayAction.resizedFrom && displayAction.resizedTo),
    true, // format is always shown
    typeof displayAction.jpegQuality === 'number',
    typeof displayAction.webpQuality === 'number',
    typeof displayAction.quantizedColors === 'number',
    Boolean(displayAction.orientationBaked),
  ].filter(Boolean).length;
  const [breakdownOpen, setBreakdownOpen] = useState(breakdownRows < 5);

  const savedPct =
    ready && comp.compressedSize
      ? Math.max(0, Math.round((1 - comp.compressedSize / comp.originalSize) * 100))
      : 0;

  // Option 3 contradicts a freshly-set auto rule when Auto ≤ this image.
  const askAgainDisabled = autoEdited && autoLimit <= sizeMib;

  const handleCompressOnce = () => {
    if (working) setSubmitting(true);
    onCompressOnce();
  };
  const handleAlways = () => {
    if (working) setSubmitting(true);
    onAlways(autoLimit);
  };
  const handleTransparentMode = (mode: TransparentMode) => {
    setTransparentMode(mode);
    onChangeTransparentMode(mode);
  };

  return (
    <DrawerOrModal
      open
      requestClose={onRequestClose}
      scope="image-compression"
      modalSize="400"
      modalFlexHeight
      // An unmounted draft still owns its pending choice. Dismiss only for
      // an explicit keyboard or pointer action.
      focusTrapOptions={{
        // Back to the message field, where the next Enter sends.
        returnFocusOnDeactivate: true,
        onDeactivate: undefined,
        clickOutsideDeactivates: () => {
          onRequestClose();
          return true;
        },
        escapeDeactivates: (event) => {
          event.stopPropagation();
          onRequestClose();
          return true;
        },
      }}
    >
      <Box direction="Column" gap="400" style={{ padding: config.space.S400 }}>
        <Box direction="Column" gap="100">
          <Box alignItems="Center" justifyContent="SpaceBetween" gap="200">
            <Text size="H4">Compress this image?</Text>
            {queueTotal > 1 && (
              <Chip variant="Secondary" radii="Pill" as="span">
                <Text size="B300">{`Image ${queueIndex + 1} of ${queueTotal}`}</Text>
              </Chip>
            )}
          </Box>
          <Text size="T200" priority="300">
            {failed
              ? 'You can change this in Settings → Media.'
              : `You can change compression for ${typeLabel} in Settings → Media.`}
          </Text>
        </Box>

        <Box gap="300" alignItems="Center">
          <FilePreviewTile file={comp.originalBlob} testId="compression-preview" />
          <Box grow="Yes" direction="Column" gap="100">
            <Text size="T300" truncate>
              <b>{getFileName(item.originalFile)}</b>
            </Text>
            <Box alignItems="Center" gap="200">
              <Text size="T200" priority="300">
                {bytesToSize(comp.originalSize)}
              </Text>
              <Icon size="50" src={Icons.ArrowRight} />
              {working && (
                <Box alignItems="Center" gap="100">
                  <Spinner size="100" variant="Secondary" />
                  <Text size="T200" priority="300">
                    Compressing…
                  </Text>
                </Box>
              )}
              {ready && !optimized && comp.compressedSize && (
                <Text size="T200" style={{ color: color.Success.Main }}>
                  {bytesToSize(comp.compressedSize)} · −{savedPct}%
                </Text>
              )}
              {optimized && (
                <Text size="T200" priority="300">
                  Compression wouldn’t save much space. Keeping the original.
                </Text>
              )}
              {failed && (
                <Text
                  size="T200"
                  style={{ color: color.Critical.Main }}
                  data-testid="compression-failed"
                >
                  This device can’t compress it.
                </Text>
              )}
            </Box>
          </Box>
        </Box>

        {failed && overLimit && (
          <Text size="T300" data-testid="compression-over-limit">
            {`The original is ${bytesToSize(
              comp.originalSize
            )}. Your server’s limit is ${bytesToSize(allowSize)}. Choose a smaller file.`}
          </Text>
        )}

        {preservedLabels.length > 0 && (
          <Box
            direction="Column"
            gap="100"
            style={{
              padding: config.space.S200,
              borderRadius: config.radii.R300,
              background: color.SurfaceVariant.Container,
            }}
          >
            <Box alignItems="Center" gap="200">
              <Icon size="100" src={Icons.Shield} />
              <Text size="T200">
                <b>Embedded data is preserved</b>
              </Text>
            </Box>
            <Text size="T200" priority="300">
              {`The compressed PNG keeps ${preservedLabels.join(', ')}.`}
            </Text>
          </Box>
        )}

        <details open={breakdownOpen} onToggle={(e) => setBreakdownOpen(e.currentTarget.open)}>
          <summary style={{ cursor: 'pointer' }}>
            <Text as="span" size="T200" priority="300">
              {ready ? 'What was done' : 'What will be done'}
            </Text>
          </summary>
          <Box direction="Column" gap="100" style={{ marginTop: config.space.S200 }}>
            {displayAction.resizedFrom && displayAction.resizedTo && (
              <Text size="T200" priority="300">
                {`Resolution: ${formatDimensions(
                  displayAction.resizedFrom.width,
                  displayAction.resizedFrom.height
                )} → ${formatDimensions(
                  displayAction.resizedTo.width,
                  displayAction.resizedTo.height
                )}`}
              </Text>
            )}
            <Text size="T200" priority="300">
              {`Format: ${displayAction.formatFrom.toUpperCase()} → ${displayAction.formatTo.toUpperCase()}`}
            </Text>
            {typeof displayAction.jpegQuality === 'number' && (
              <Text size="T200" priority="300">{`JPEG quality: ${displayAction.jpegQuality}`}</Text>
            )}
            {typeof displayAction.webpQuality === 'number' && (
              <Text size="T200" priority="300">{`WebP quality: ${displayAction.webpQuality}`}</Text>
            )}
            {typeof displayAction.quantizedColors === 'number' && (
              <Text size="T200" priority="300">{`Colors: ${displayAction.quantizedColors}`}</Text>
            )}
            {displayAction.orientationBaked && (
              <Text size="T200" priority="300">
                Image orientation corrected
              </Text>
            )}
          </Box>
        </details>

        {failed ? (
          <Box direction="Column" gap="200">
            {!overLimit && (
              <Button ref={firstAnswerRef} variant="Primary" radii="300" onClick={onDeclineOnce}>
                <Text size="B400">Keep it as it is</Text>
              </Button>
            )}
            <Button
              variant={overLimit ? 'Primary' : 'Secondary'}
              fill={overLimit ? 'Solid' : 'Soft'}
              radii="300"
              onClick={onRemove}
            >
              <Text size="B400">Remove it</Text>
            </Button>
          </Box>
        ) : (
          <Box direction="Column" gap="200">
            <Button
              ref={firstAnswerRef}
              variant="Primary"
              radii="300"
              onClick={handleCompressOnce}
              before={submitting && working ? <Spinner size="100" variant="Primary" /> : undefined}
            >
              <Text size="B400">Compress this image only</Text>
            </Button>
            <Button
              variant="Primary"
              fill="Soft"
              radii="300"
              onClick={handleAlways}
              aria-label={`Automatically compress ${typeLabel} at ${autoLimit} MiB or more`}
            >
              <Text size="B400">{`Auto-compress at ${autoLimit}\u00a0MiB+`}</Text>
            </Button>
            <Button variant="Secondary" fill="Soft" radii="300" onClick={onDeclineOnce}>
              <Text size="B400">Use the original this time</Text>
            </Button>
            <Button
              variant="Secondary"
              fill="None"
              radii="300"
              onClick={onDisableCategory}
              aria-label={`Turn off compression for ${typeLabel}`}
            >
              <Text size="B400">Never compress this type</Text>
            </Button>
            {askAgainDisabled && (
              <Text size="T200" priority="300">
                {`Automatic compression now applies to ${typeLabel} at ${autoLimit} MiB or more.`}
              </Text>
            )}
          </Box>
        )}

        {!failed && (
          <Box direction="Column" gap="200">
            <Chip
              variant="SurfaceVariant"
              radii="Pill"
              onClick={() => setShowAdvanced((v) => !v)}
              before={
                <Icon size="100" src={showAdvanced ? Icons.ChevronTop : Icons.ChevronBottom} />
              }
            >
              <Text size="B300">Advanced</Text>
            </Chip>
            {showAdvanced && (
              <Box direction="Column" gap="300">
                <Box direction="Column" gap="100">
                  <Text id={`${id}ask`} size="T200" priority="300">
                    Ask starting at (MiB)
                  </Text>
                  <Input
                    aria-labelledby={`${id}ask`}
                    type="number"
                    variant="Secondary"
                    radii="300"
                    defaultValue={String(askThreshold)}
                    onChange={(e: React.ChangeEvent<HTMLInputElement>) => {
                      const v = Number(e.target.value);
                      if (!Number.isNaN(v) && v > 0) {
                        setAskThreshold(v);
                        onSetAskThreshold(v);
                      }
                    }}
                  />
                </Box>
                <Box direction="Column" gap="100">
                  <Text id={`${id}always`} size="T200" priority="300">
                    Compress automatically starting at (MiB)
                  </Text>
                  <Input
                    aria-labelledby={`${id}always`}
                    type="number"
                    variant="Secondary"
                    radii="300"
                    defaultValue={String(autoLimit)}
                    onChange={(e: React.ChangeEvent<HTMLInputElement>) => {
                      const v = Number(e.target.value);
                      if (!Number.isNaN(v) && v > 0) {
                        setAutoLimit(v);
                        setAutoEdited(true);
                        onSetAutoThreshold(v);
                      }
                    }}
                  />
                </Box>
                {category === 'transparent' && (
                  <Box direction="Column" gap="100">
                    <Text size="T200" priority="300">
                      Compression for transparent images
                    </Text>
                    <Box gap="100" wrap="Wrap">
                      {(
                        (preserve
                          ? ['png', 'quantize']
                          : ['png', 'quantize', 'webp']) as TransparentMode[]
                      ).map((mode) => (
                        <Chip
                          key={mode}
                          variant={transparentMode === mode ? 'Primary' : 'SurfaceVariant'}
                          radii="Pill"
                          onClick={() => handleTransparentMode(mode)}
                        >
                          <Text size="B300">{TRANSPARENT_MODE_LABEL[mode]}</Text>
                        </Chip>
                      ))}
                    </Box>
                  </Box>
                )}
              </Box>
            )}
          </Box>
        )}

        <Line variant="SurfaceVariant" size="300" />
        <Box alignItems="Center" gap="200">
          <Icon size="100" src={Icons.Pin} />
          <Text size="T200" priority="300">
            Dirac also removes location data it recognizes when you keep the original.
          </Text>
        </Box>
      </Box>
    </DrawerOrModal>
  );
}
